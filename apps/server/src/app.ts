/**
 * The HTTP application: routes of the API (docs/API.md) and the static web vault.
 *
 * Invariants:
 * - The server stores and returns ciphertext only. It never sees the master password, the master key or the
 *   user key; it checks a hash of the client's auth key.
 * - Every write to a vault moves the vault's sync cursor inside the same transaction, so
 *   `GET /api/sync?since=N` returns exactly what changed after N. The cursor belongs to this node.
 * - An item's revision identifies its content on every node. Updates and deletes name the revision they
 *   were based on; a mismatch is a 409 with the current item.
 * - Unknown e-mails get a stable fake salt from prelogin, so the endpoint does not reveal who has an account.
 */
import { statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { base32Decode, base32Encode, buildTotpUri, randomBytes, toB64Url, verifyTotp } from '@arx/core';
import {
  type AccountInfo,
  BatchCreateRequest,
  ChangePasswordRequest,
  ConflictRevision,
  DEFAULT_KDF,
  type Device,
  ItemId,
  type ItemRecord,
  KdfParams,
  LIMITS,
  LoginRequest,
  PreloginRequest,
  PutItemRequest,
  RegisterRequest,
  ResolveConflictRequest,
  RestoreItemsRequest,
  RotateKeyRequest,
  type ServerInfo,
  type SessionInfo,
  TwoFactorDisableRequest,
  TwoFactorEnableRequest,
  VerifyPasswordRequest,
} from '@arx/shared';
import type { ClusterNode } from './cluster.ts';
import type { Config } from './config.ts';
import type { ItemRow, SessionRow, Store, UserRow } from './db.ts';
import {
  badRequest,
  errorResponse,
  HttpError,
  json,
  notFound,
  ok,
  readJson,
  unauthorized,
  webHeaders,
} from './http.ts';
import { LIMIT, type RateLimiter } from './ratelimit.ts';
import { mergeRestored } from './replication.ts';
import {
  hashAuthKey,
  hmacSha256,
  newId,
  newRecoveryCode,
  newSessionToken,
  normalizeCode,
  sha256Hex,
  verifyAuthKey,
} from './secrets.ts';

export const SESSION_IDLE_MS = 30 * 24 * 3600_000;
export const SESSION_MAX_MS = 365 * 24 * 3600_000;
const SESSION_TOUCH_MS = 5 * 60_000;

export interface AppDeps {
  config: Config;
  store: Store;
  serverKey: Uint8Array;
  limiter: RateLimiter;
  version: string;
  /** This node's place in a cluster, if it is in one. */
  cluster?: ClusterNode | null;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

interface Ctx {
  req: Request;
  url: URL;
  ip: string | null;
  params: string[];
}

interface AuthCtx extends Ctx {
  user: UserRow;
  session: SessionRow;
}

type Route =
  | { method: string; path: RegExp; auth: false; handler: (ctx: Ctx) => Promise<Response> | Response }
  | { method: string; path: RegExp; auth: true; handler: (ctx: AuthCtx) => Promise<Response> | Response };

export interface App {
  fetch(req: Request, ip: string | null): Promise<Response>;
}

export function createApp(deps: AppDeps): App {
  const { config, store, limiter } = deps;
  const cluster = deps.cluster ?? null;
  const now = deps.now ?? Date.now;
  const iso = (ms = now()) => new Date(ms).toISOString();
  const log = deps.log ?? ((e) => console.log(JSON.stringify({ t: iso(), ...e })));
  let dummyHash: Promise<string> | null = null;

  // ----------------------------------------------------------------------------------- helpers

  function accountInfo(user: UserRow): AccountInfo {
    return {
      id: user.id,
      email: user.email,
      kdf: KdfParams.parse(JSON.parse(user.kdf)),
      salt: user.salt,
      protectedUserKey: user.protected_user_key,
      twoFactorEnabled: user.totp_enabled === 1,
      createdAt: user.created_at,
    };
  }

  function record(row: ItemRow): ItemRecord {
    return {
      id: row.id,
      revision: row.revision,
      data: row.data,
      updatedAt: row.updated_at,
      vv: JSON.parse(row.vv),
      keyEpoch: row.key_epoch,
    };
  }

  function event(
    type: string,
    userId: string | null,
    ip: string | null,
    detail: Record<string, unknown> | null = null,
  ) {
    store.event(type, userId, ip, detail, iso());
    log({ event: type, user: userId, ip, ...(detail ?? {}) });
  }

  function createSession(user: UserRow, device: Device, ctx: Ctx) {
    const token = newSessionToken();
    const t = now();
    const session = {
      id: newId(),
      user_id: user.id,
      token_hash: sha256Hex(token),
      device_name: device.name,
      device_type: device.type,
      ip: ctx.ip,
      user_agent: ctx.req.headers.get('user-agent')?.slice(0, 300) ?? null,
      created_at: iso(t),
      last_used_at: iso(t),
      expires_at: iso(t + SESSION_IDLE_MS),
    };
    store.insertSession(session);
    return { token, sessionId: session.id, account: accountInfo(user) };
  }

  async function authenticate(ctx: Ctx): Promise<AuthCtx> {
    const header = ctx.req.headers.get('authorization') ?? '';
    const match = /^Bearer (arx_[A-Za-z0-9_-]{43})$/.exec(header);
    if (!match) throw unauthorized();
    const session = store.sessionByTokenHash(sha256Hex(match[1] as string));
    const t = now();
    if (!session || Date.parse(session.expires_at) <= t) throw unauthorized('session expired');
    const user = store.userById(session.user_id);
    if (!user) throw unauthorized();
    if (t - Date.parse(session.last_used_at) > SESSION_TOUCH_MS || session.ip !== ctx.ip) {
      const expires = Math.min(t + SESSION_IDLE_MS, Date.parse(session.created_at) + SESSION_MAX_MS);
      store.touchSession(session.id, iso(t), iso(expires), ctx.ip);
    }
    return { ...ctx, user, session };
  }

  /** Checks the auth key of a logged-in user before a sensitive change. Rate-limited per user. */
  async function requirePassword(ctx: AuthCtx, authKey: string): Promise<void> {
    const key = `pw:${ctx.user.id}`;
    limiter.check(key, LIMIT.passwordCheck);
    if (!(await verifyAuthKey(authKey, ctx.user.auth_hash))) {
      limiter.hit(key, LIMIT.passwordCheck);
      event('password_check_failed', ctx.user.id, ctx.ip);
      throw new HttpError(403, 'invalid_credentials', 'wrong master password');
    }
  }

  function serverInfo(): ServerInfo {
    const removed = cluster?.removed() ?? [];
    return {
      name: 'arx',
      version: deps.version,
      signup: signupMode(),
      ...(cluster ? { nodes: cluster.nodes(), synced: cluster.synced() } : {}),
      ...(removed.length > 0 ? { removed } : {}),
    };
  }

  function fakeSalt(email: string): string {
    return toB64Url(hmacSha256(deps.serverKey, `prelogin:${email}`).slice(0, 16));
  }

  function clientIpKey(ctx: Ctx): string {
    return ctx.ip ?? 'unknown';
  }

  // ---------------------------------------------------------------------------------- handlers

  async function prelogin(ctx: Ctx) {
    limiter.hit(`prelogin:${clientIpKey(ctx)}`, LIMIT.prelogin);
    const { email } = await readJson(ctx.req, PreloginRequest);
    const user = store.userByEmail(email);
    if (!user) return json({ kdf: DEFAULT_KDF, salt: fakeSalt(email) });
    return json({ kdf: JSON.parse(user.kdf), salt: user.salt });
  }

  /**
   * Registration mode in effect. A `closed` server without any account accepts one bootstrap path, an
   * invite issued with the admin CLI, so its owner can create the first account; after that it is closed.
   */
  function signupMode(): Config['signup'] {
    if (config.signup === 'closed' && store.userCount() === 0) return 'invite';
    return config.signup;
  }

  async function register(ctx: Ctx) {
    limiter.hit(`register:${clientIpKey(ctx)}`, LIMIT.register);
    const body = await readJson(ctx.req, RegisterRequest);
    const closed = () => new HttpError(403, 'signup_closed', 'registration is closed');
    if (signupMode() === 'closed') throw closed();
    const authHash = await hashAuthKey(body.authKey);
    const t = iso();
    const user = store.db.transaction(() => {
      // Again inside the transaction: another registration may have finished the bootstrap meanwhile.
      const mode = signupMode();
      if (mode === 'closed') throw closed();
      if (store.userByEmail(body.email))
        throw new HttpError(409, 'email_taken', 'this e-mail is already registered');
      if (mode === 'invite') {
        if (
          !body.invite ||
          !store.consumeInvite(sha256Hex(body.invite.trim().toLowerCase()), body.email, t)
        ) {
          throw new HttpError(403, 'invalid_invite', 'a valid invite code is required');
        }
      }
      const id = newId();
      store.insertUser({
        id,
        email: body.email,
        authHash,
        kdf: body.kdf,
        salt: body.salt,
        protectedUserKey: body.protectedUserKey,
        now: t,
      });
      return store.userById(id) as UserRow;
    })();
    event('account_created', user.id, ctx.ip, { email: user.email });
    return json(createSession(user, body.device, ctx), 201);
  }

  async function login(ctx: Ctx) {
    limiter.hit(`login:ip:${clientIpKey(ctx)}`, LIMIT.loginPerIp);
    const body = await readJson(ctx.req, LoginRequest);
    const emailKey = `login:email:${body.email}`;
    limiter.check(emailKey, LIMIT.loginFailuresPerEmail);
    const user = store.userByEmail(body.email);

    const fail = (detail: string) => {
      limiter.hit(emailKey, LIMIT.loginFailuresPerEmail);
      event('login_failed', user?.id ?? null, ctx.ip, { email: body.email, reason: detail });
    };

    if (!user) {
      // Spend the same time as for a real account.
      dummyHash ??= hashAuthKey(toB64Url(randomBytes(32)));
      await verifyAuthKey(body.authKey, await dummyHash);
      fail('unknown_email');
      throw new HttpError(401, 'invalid_credentials', 'wrong e-mail or master password');
    }
    if (!(await verifyAuthKey(body.authKey, user.auth_hash))) {
      fail('wrong_password');
      throw new HttpError(401, 'invalid_credentials', 'wrong e-mail or master password');
    }

    if (user.totp_enabled) {
      if (body.recoveryCode) {
        if (!user.recovery_hash || sha256Hex(normalizeCode(body.recoveryCode)) !== user.recovery_hash) {
          fail('wrong_recovery_code');
          throw new HttpError(401, 'invalid_two_factor', 'wrong recovery code');
        }
        store.setTotp(user.id, { secret: null, enabled: false, recoveryHash: null, now: iso() });
        event('two_factor_recovery_used', user.id, ctx.ip);
      } else if (body.totp) {
        const step = await verifyTotp(base32Decode(user.totp_secret ?? ''), body.totp, now());
        if (step === null || !store.useTotpStep(user.id, step)) {
          fail('wrong_totp');
          throw new HttpError(401, 'invalid_two_factor', 'wrong or already used code');
        }
      } else {
        return json({ error: 'two_factor_required', message: 'two-factor code required' }, 401);
      }
    }

    limiter.reset(emailKey);
    const fresh = store.userById(user.id) as UserRow;
    const res = createSession(fresh, body.device, ctx);
    event('login', user.id, ctx.ip, { device: body.device.name });
    return json(res);
  }

  function logout(ctx: AuthCtx) {
    store.deleteSession(ctx.user.id, ctx.session.id);
    return ok();
  }

  function account(ctx: AuthCtx) {
    return json(accountInfo(ctx.user));
  }

  async function changePassword(ctx: AuthCtx) {
    const body = await readJson(ctx.req, ChangePasswordRequest);
    await requirePassword(ctx, body.authKey);
    const authHash = await hashAuthKey(body.newAuthKey);
    store.db.transaction(() => {
      store.updatePassword(ctx.user.id, {
        authHash,
        kdf: body.newKdf,
        salt: body.newSalt,
        protectedUserKey: body.newProtectedUserKey,
        now: iso(),
        keepSession: ctx.session.id,
      });
      store.deleteOtherSessions(ctx.user.id, ctx.session.id);
    })();
    event('password_changed', ctx.user.id, ctx.ip);
    return ok();
  }

  async function rotateKey(ctx: AuthCtx) {
    const body = await readJson(ctx.req, RotateKeyRequest);
    await requirePassword(ctx, body.authKey);
    // Whatever another node holds under the old key would be lost: refuse unless all are here and heard.
    const unreachable = (await cluster?.catchUp()) ?? [];
    if (unreachable.length > 0) {
      throw new HttpError(
        409,
        'peer_unreachable',
        `other nodes of the cluster are unreachable: ${unreachable.join(', ')}`,
      );
    }
    const authHash = await hashAuthKey(body.newAuthKey);
    const t = iso();
    store.db.transaction(() => {
      const first = store.head() + 1;
      const live = store.liveItems(ctx.user.id);
      const sent = new Map(body.items.map((i) => [i.id, i.data]));
      if (sent.size !== body.items.length || live.length !== sent.size || live.some((r) => !sent.has(r.id))) {
        throw new HttpError(409, 'conflict', 'the vault changed meanwhile; sync and try again');
      }
      // The password first: items are written under the key epoch it starts.
      store.updatePassword(ctx.user.id, {
        authHash,
        kdf: body.newKdf,
        salt: body.newSalt,
        protectedUserKey: body.newProtectedUserKey,
        now: t,
        keepSession: ctx.session.id,
        rotated: true,
      });
      for (const row of live) store.writeItem(ctx.user.id, row.id, sent.get(row.id) as string, t);
      store.addAtomicRange(first, store.head());
      store.refreshVaultSize(ctx.user.id);
      store.deleteOtherSessions(ctx.user.id, ctx.session.id);
    })();
    event('key_rotated', ctx.user.id, ctx.ip, { items: body.items.length });
    return ok();
  }

  async function deleteAccount(ctx: AuthCtx) {
    const body = await readJson(ctx.req, VerifyPasswordRequest);
    await requirePassword(ctx, body.authKey);
    store.deleteUser(ctx.user.id);
    event('account_deleted', ctx.user.id, ctx.ip, { email: ctx.user.email });
    return ok();
  }

  function sessions(ctx: AuthCtx) {
    const list: SessionInfo[] = store.sessionsOf(ctx.user.id).map((s) => ({
      id: s.id,
      deviceName: s.device_name,
      deviceType: s.device_type,
      createdAt: s.created_at,
      lastUsedAt: s.last_used_at,
      expiresAt: s.expires_at,
      ip: s.ip,
      current: s.id === ctx.session.id,
    }));
    return json({ sessions: list });
  }

  function revokeSession(ctx: AuthCtx) {
    const id = ctx.params[0] as string;
    if (!store.deleteSession(ctx.user.id, id)) throw notFound('no such session');
    event('session_revoked', ctx.user.id, ctx.ip, { session: id });
    return ok();
  }

  async function twoFactorSetup(ctx: AuthCtx) {
    const body = await readJson(ctx.req, VerifyPasswordRequest);
    await requirePassword(ctx, body.authKey);
    if (ctx.user.totp_enabled)
      throw new HttpError(409, 'conflict', 'two-factor authentication is already on');
    const secret = randomBytes(20);
    store.setTotp(ctx.user.id, {
      secret: base32Encode(secret),
      enabled: false,
      recoveryHash: null,
      now: iso(),
    });
    return json({
      secret: base32Encode(secret),
      uri: buildTotpUri({ secret, issuer: 'Arx', account: ctx.user.email }),
    });
  }

  async function twoFactorEnable(ctx: AuthCtx) {
    const body = await readJson(ctx.req, TwoFactorEnableRequest);
    if (ctx.user.totp_enabled)
      throw new HttpError(409, 'conflict', 'two-factor authentication is already on');
    if (!ctx.user.totp_secret) throw badRequest('start the setup first');
    const key = `pw:${ctx.user.id}`;
    limiter.check(key, LIMIT.passwordCheck);
    const step = await verifyTotp(base32Decode(ctx.user.totp_secret), body.code, now());
    if (step === null) {
      limiter.hit(key, LIMIT.passwordCheck);
      throw new HttpError(400, 'invalid_two_factor', 'wrong code; check the time on your phone');
    }
    const recoveryCode = newRecoveryCode();
    store.setTotp(ctx.user.id, {
      secret: ctx.user.totp_secret,
      enabled: true,
      recoveryHash: sha256Hex(normalizeCode(recoveryCode)),
      now: iso(),
    });
    store.useTotpStep(ctx.user.id, step);
    event('two_factor_enabled', ctx.user.id, ctx.ip);
    return json({ recoveryCode });
  }

  async function twoFactorDisable(ctx: AuthCtx) {
    const body = await readJson(ctx.req, TwoFactorDisableRequest);
    await requirePassword(ctx, body.authKey);
    if (ctx.user.totp_enabled) {
      const step = body.code
        ? await verifyTotp(base32Decode(ctx.user.totp_secret ?? ''), body.code, now())
        : null;
      if (step === null || !store.useTotpStep(ctx.user.id, step)) {
        throw new HttpError(400, 'invalid_two_factor', 'wrong or already used code');
      }
    }
    store.setTotp(ctx.user.id, { secret: null, enabled: false, recoveryHash: null, now: iso() });
    event('two_factor_disabled', ctx.user.id, ctx.ip);
    return ok();
  }

  function sync(ctx: AuthCtx) {
    const raw = ctx.url.searchParams.get('since') ?? '0';
    const since = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(since))
      throw badRequest('since must be a revision number');
    return store.db.transaction(() => {
      const user = store.userById(ctx.user.id) as UserRow;
      const full = since === 0 || since > user.revision;
      const rows = full ? store.liveItems(user.id) : store.itemsSince(user.id, since);
      const conflicts = store.pendingConflicts(user.id);
      return json({
        revision: user.revision,
        full,
        items: rows.map(record),
        protectedUserKey: user.protected_user_key,
        ...(cluster ? { nodes: cluster.nodes() } : {}),
        ...(conflicts.length > 0
          ? {
              conflicts: conflicts.map((c) => ({ id: c.item_id, revision: c.revision, data: c.data })),
            }
          : {}),
      });
    })();
  }

  function parseItemId(ctx: Ctx): string {
    const parsed = ItemId.safeParse(ctx.params[0]);
    if (!parsed.success) throw badRequest('item id must be a lowercase UUID');
    return parsed.data;
  }

  function checkQuota(userId: string): void {
    if (store.refreshVaultSize(userId) > LIMITS.vaultMaxChars) {
      throw new HttpError(413, 'quota_exceeded', 'the vault is full');
    }
  }

  async function putItem(ctx: AuthCtx) {
    const id = parseItemId(ctx);
    const body = await readJson(ctx.req, PutItemRequest);
    const t = iso();
    const result = store.db.transaction(() => {
      const existing = store.item(ctx.user.id, id);
      if (body.baseRevision === null) {
        if (existing)
          throw new HttpError(409, 'conflict', 'item already exists', { current: record(existing) });
        if (store.liveItemCount(ctx.user.id) >= LIMITS.vaultMaxItems) {
          throw new HttpError(413, 'quota_exceeded', 'too many items');
        }
      } else {
        if (!existing) throw notFound('no such item');
        if (existing.revision !== body.baseRevision || existing.data === null) {
          throw new HttpError(409, 'conflict', 'item changed on another device', {
            current: record(existing),
          });
        }
      }
      const row = store.writeItem(ctx.user.id, id, body.data, t);
      checkQuota(ctx.user.id);
      return { item: record(row), revision: row.seq };
    })();
    return json(result, body.baseRevision === null ? 201 : 200);
  }

  function deleteItem(ctx: AuthCtx) {
    const id = parseItemId(ctx);
    const raw = ctx.url.searchParams.get('baseRevision') ?? '';
    if (!/^\d+$/.test(raw)) throw badRequest('baseRevision is required');
    const baseRevision = Number(raw);
    const t = iso();
    const result = store.db.transaction(() => {
      const existing = store.item(ctx.user.id, id);
      if (!existing || existing.data === null) throw notFound('no such item');
      if (existing.revision !== baseRevision) {
        throw new HttpError(409, 'conflict', 'item changed on another device', { current: record(existing) });
      }
      const row = store.writeItem(ctx.user.id, id, null, t);
      store.refreshVaultSize(ctx.user.id);
      return { item: record(row), revision: row.seq };
    })();
    return json(result);
  }

  async function batchCreate(ctx: AuthCtx) {
    const body = await readJson(ctx.req, BatchCreateRequest);
    const t = iso();
    const result = store.db.transaction(() => {
      const ids = new Set(body.items.map((i) => i.id));
      if (ids.size !== body.items.length) throw badRequest('duplicate item ids');
      for (const { id } of body.items) {
        const existing = store.item(ctx.user.id, id);
        if (existing)
          throw new HttpError(409, 'conflict', `item ${id} already exists`, { current: record(existing) });
      }
      if (store.liveItemCount(ctx.user.id) + body.items.length > LIMITS.vaultMaxItems) {
        throw new HttpError(413, 'quota_exceeded', 'too many items');
      }
      const rows = body.items.map((i) => store.writeItem(ctx.user.id, i.id, i.data, t));
      checkQuota(ctx.user.id);
      return { items: rows.map(record), revision: store.vaultCursor(ctx.user.id) };
    })();
    return json(result, 201);
  }

  async function restoreItems(ctx: AuthCtx) {
    const body = await readJson(ctx.req, RestoreItemsRequest);
    store.db.transaction(() => {
      const conflicts = mergeRestored(store, ctx.user, body.items);
      if (conflicts > 0) event('restored_with_conflicts', ctx.user.id, ctx.ip, { conflicts });
      if (store.liveItemCount(ctx.user.id) > LIMITS.vaultMaxItems) {
        throw new HttpError(413, 'quota_exceeded', 'too many items');
      }
      checkQuota(ctx.user.id);
    })();
    return json({ ok: true });
  }

  async function resolveConflict(ctx: AuthCtx) {
    const id = parseItemId(ctx);
    const revision = ConflictRevision.safeParse(Number(ctx.params[1]));
    if (!revision.success) throw badRequest('revision must be a number');
    const { copy } = await readJson(ctx.req, ResolveConflictRequest);
    const t = iso();
    const item = store.db.transaction(() => {
      if (!store.conflict(ctx.user.id, id, revision.data)) throw notFound('no such conflict');
      store.resolveConflict(ctx.user.id, id, revision.data);
      // Another client may have saved this copy first.
      if (!copy || store.item(ctx.user.id, copy.id)) return null;
      const row = store.writeItem(ctx.user.id, copy.id, copy.data, t, { outsideHistory: true });
      checkQuota(ctx.user.id);
      return record(row);
    })();
    return json({ item });
  }

  // ------------------------------------------------------------------------------------ routing

  const routes: Route[] = [
    { method: 'GET', path: /^\/api\/health$/, auth: false, handler: () => json({ ok: true }) },
    {
      method: 'GET',
      path: /^\/api\/info$/,
      auth: false,
      handler: () => json(serverInfo()),
    },
    { method: 'POST', path: /^\/api\/auth\/prelogin$/, auth: false, handler: prelogin },
    { method: 'POST', path: /^\/api\/auth\/register$/, auth: false, handler: register },
    { method: 'POST', path: /^\/api\/auth\/login$/, auth: false, handler: login },
    { method: 'POST', path: /^\/api\/auth\/logout$/, auth: true, handler: logout },
    { method: 'GET', path: /^\/api\/account$/, auth: true, handler: account },
    { method: 'POST', path: /^\/api\/account\/password$/, auth: true, handler: changePassword },
    { method: 'POST', path: /^\/api\/account\/rotate-key$/, auth: true, handler: rotateKey },
    { method: 'POST', path: /^\/api\/account\/delete$/, auth: true, handler: deleteAccount },
    { method: 'GET', path: /^\/api\/account\/sessions$/, auth: true, handler: sessions },
    { method: 'DELETE', path: /^\/api\/account\/sessions\/([^/]+)$/, auth: true, handler: revokeSession },
    { method: 'POST', path: /^\/api\/account\/2fa\/setup$/, auth: true, handler: twoFactorSetup },
    { method: 'POST', path: /^\/api\/account\/2fa\/enable$/, auth: true, handler: twoFactorEnable },
    { method: 'POST', path: /^\/api\/account\/2fa\/disable$/, auth: true, handler: twoFactorDisable },
    { method: 'GET', path: /^\/api\/sync$/, auth: true, handler: sync },
    { method: 'POST', path: /^\/api\/items\/batch$/, auth: true, handler: batchCreate },
    { method: 'POST', path: /^\/api\/items\/restore$/, auth: true, handler: restoreItems },
    { method: 'PUT', path: /^\/api\/items\/([^/]+)$/, auth: true, handler: putItem },
    { method: 'DELETE', path: /^\/api\/items\/([^/]+)$/, auth: true, handler: deleteItem },
    {
      method: 'POST',
      path: /^\/api\/items\/([^/]+)\/conflicts\/(\d+)$/,
      auth: true,
      handler: resolveConflict,
    },
  ];

  async function api(ctx: Ctx): Promise<Response> {
    let pathMatched = false;
    for (const route of routes) {
      const m = route.path.exec(ctx.url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (route.method !== ctx.req.method) continue;
      const routed = { ...ctx, params: m.slice(1).map(decodeURIComponent) };
      if (route.auth) return route.handler(await authenticate(routed));
      return route.handler(routed);
    }
    if (pathMatched) throw new HttpError(405, 'bad_request', 'method not allowed');
    throw notFound();
  }

  /** The web vault of one node moves to another when its own fails, so nodes accept each other's pages. */
  function withCors(req: Request, res: Response): Response {
    const origin = req.headers.get('origin');
    if (!origin || !cluster?.nodes().includes(origin)) return res;
    res.headers.set('access-control-allow-origin', origin);
    res.headers.set('vary', 'origin');
    return res;
  }

  function preflight(req: Request): Response {
    return withCors(
      req,
      new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-methods': 'GET, POST, PUT, DELETE',
          'access-control-allow-headers': 'accept, authorization, content-type',
          'access-control-max-age': '600',
        },
      }),
    );
  }

  function staticFile(pathname: string): Response {
    const hsts = config.publicUrl?.startsWith('https://') ?? false;
    const connect = cluster?.nodes() ?? [];
    if (!config.webDir) return new Response('Arx web vault is not built', { status: 404 });
    let rel: string;
    try {
      rel = normalize(decodeURIComponent(pathname)).replace(/^\/+/, '');
    } catch {
      return new Response('bad path', { status: 400 });
    }
    if (rel.startsWith('..') || rel.includes('\0')) return new Response('not found', { status: 404 });
    const path = join(config.webDir, rel);
    let isFile = false;
    try {
      isFile = rel !== '' && statSync(path).isFile();
    } catch {
      isFile = false;
    }
    if (isFile) {
      const immutable = rel.startsWith('assets/');
      return new Response(Bun.file(path), {
        headers: {
          ...webHeaders({ hsts, html: path.endsWith('.html'), connect }),
          'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        },
      });
    }
    // Single-page app: every other path renders the shell.
    const index = join(config.webDir, 'index.html');
    return new Response(Bun.file(index), {
      headers: {
        ...webHeaders({ hsts, html: true, connect }),
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
      },
    });
  }

  return {
    async fetch(req, ip) {
      const url = new URL(req.url);
      // Plain http that reached us through the proxy: send the browser to https before anything else.
      if (
        config.trustProxy &&
        config.publicUrl?.startsWith('https://') &&
        req.headers.get('x-forwarded-proto')?.toLowerCase() === 'http'
      ) {
        return new Response(null, {
          status: 308,
          headers: { location: `${config.publicUrl}${url.pathname}${url.search}` },
        });
      }
      const ctx: Ctx = { req, url, ip, params: [] };
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') return preflight(req);
        try {
          if (url.pathname.startsWith('/api/cluster/')) {
            if (!cluster) throw notFound();
            return await cluster.handle(req, url);
          }
          return withCors(req, await api(ctx));
        } catch (e) {
          if (e instanceof HttpError) return withCors(req, errorResponse(e));
          log({
            level: 'error',
            path: url.pathname,
            method: req.method,
            error: String(e),
            stack: (e as Error)?.stack,
          });
          return withCors(req, errorResponse(new HttpError(500, 'internal', 'internal error')));
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD')
        return new Response('method not allowed', { status: 405 });
      return staticFile(url.pathname);
    },
  };
}
