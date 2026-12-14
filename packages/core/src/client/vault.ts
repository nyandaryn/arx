/**
 * The client-side vault: session, keys, encrypted cache and decrypted view. Web vault and extension
 * background both run one instance; UIs read `snapshot()` and call the async methods.
 *
 * State machine: logged-out → (login | register) → unlocked ⇄ locked → (logout | session revoked) → logged-out.
 *
 * Invariants:
 * - Only ciphertext is persisted (`VaultStorage`). The user key and decrypted items live in memory and
 *   are dropped by `lock()`.
 * - Every mutation of the record cache (sync, save, delete, import) runs through one queue, so a slow
 *   sync cannot overwrite a save that finished while it was in flight.
 * - A 401 from the server means the session is gone (revoked, expired, password changed on another
 *   device): the local session and cache are cleared, the e-mail is kept for the login form. In a cluster
 *   only when no node accepts the session and none is out of reach: a node may simply not have heard of
 *   it yet, and a wrong guess here would throw away the only copy of the cache. A node the cluster has
 *   removed is not waited for: the node that refused the session says which those are, because the list
 *   from the last sync is renewed only by a sync, and a sync takes a session.
 * - A refused session is not a failed connection (`sessionRejected`): the server answered, and waiting
 *   will not help. The way out is to sign in again.
 * - In a cluster the client learns the nodes from every sync. When the node in use fails, every call moves
 *   to another node that accepts the session and retries there; when `serverUrl` comes back, it moves home.
 *   Sync cursors mean nothing on another node, so a move starts over with a full sync. Item revisions do
 *   mean the same everywhere, so a retried edit keeps its protection against overwriting a newer version.
 * - A move never loses what the cache holds and the new node does not: the failed node may be gone for good
 *   and this cache the last copy. The new node gets those versions with their history and merges them as it
 *   would replicated ones (`stranded`).
 * - The user key in memory always opens what the account says. If the wrapped key changes under a running
 *   session, the vault locks: writing on with the old key would make items nobody can decrypt.
 */
import {
  type AccountInfo,
  type Device,
  type ItemConflict,
  type ItemRecord,
  type KdfParams,
  LIMITS,
  type RestoreItemsRequest,
  type SyncResponse,
  type VersionVector,
} from '@arx/shared';
import {
  createAccountKeys,
  derivePasswordKeys,
  itemAad,
  rewrapUserKey,
  unwrapUserKey,
} from '../crypto/account.ts';
import { toHex, utf8Encode } from '../crypto/bytes.ts';
import { assertKdfStrength } from '../crypto/kdf.ts';
import { SymmetricKey } from '../crypto/symmetric.ts';
import { nowIso, relinkItems, type VaultEntry, VaultItem } from '../vault/items.ts';
import { ApiClient, ApiError, NetworkError } from './api.ts';

export type VaultStatus = 'logged-out' | 'locked' | 'unlocked';

export interface CachedRecord {
  revision: number;
  data: string;
  updatedAt: string;
  vv?: VersionVector;
  keyEpoch?: number;
}

export interface PersistedSession {
  token: string;
  sessionId: string;
  account: AccountInfo;
  revision: number;
  records: Record<string, CachedRecord>;
  /** The cache as it was on leaving a node, until the new node has been given what it lacks. */
  stranded?: Record<string, CachedRecord>;
}

export interface PersistedVault {
  v: 1;
  /** The server this client was pointed at, and where it returns after a failure. */
  serverUrl: string;
  /** The node in use, when that is not `serverUrl`. */
  activeUrl?: string;
  /** Addresses of the cluster's nodes, as of the last sync. */
  nodes?: string[];
  /** Last e-mail used, to prefill the login form. */
  email: string;
  session: PersistedSession | null;
}

export interface VaultStorage {
  load(): Promise<PersistedVault | null>;
  save(state: PersistedVault): Promise<void>;
}

export class MemoryStorage implements VaultStorage {
  constructor(private state: PersistedVault | null = null) {}
  async load() {
    return this.state ? structuredClone(this.state) : null;
  }
  async save(state: PersistedVault) {
    this.state = structuredClone(state);
  }
}

export interface ItemProblem {
  id: string;
  error: string;
}

export interface VaultSnapshot {
  status: VaultStatus;
  /** The server this client was pointed at. */
  serverUrl: string;
  /** The node in use: `serverUrl`, or another node while that one is down. */
  activeUrl: string;
  /** All nodes of the cluster; empty for a single server. */
  nodes: readonly string[];
  email: string;
  account: AccountInfo | null;
  /** Unlocked only. Includes trashed items and folders; sorted by name. */
  entries: readonly VaultEntry[];
  /** Records that could not be decrypted or parsed (corrupt, or written by a newer client). */
  problems: readonly ItemProblem[];
  syncing: boolean;
  lastSyncAt: number | null;
  syncError: string | null;
  /**
   * The server refused the session: it was revoked, it expired, or the password changed. Logged out, this
   * is why. With a session, the node in use refused it and it is kept only because another node, which may
   * still know it, could not be asked. Either way the server answered: this is not a lost connection.
   */
  sessionRejected: boolean;
}

export class VaultLockedError extends Error {
  constructor() {
    super('vault is locked');
    this.name = 'VaultLockedError';
  }
}

export class ConflictError extends Error {
  constructor() {
    super('the item was changed on another device');
    this.name = 'ConflictError';
  }
}

export interface VaultOptions {
  storage: VaultStorage;
  device: Device;
  defaultServerUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** A node that has failed gets this long to answer, so that the search for another stays quick. */
const PROBE_TIMEOUT_MS = 4_000;
/** How much of the cache goes to a new node in one request. */
const RESTORE_BATCH_ITEMS = Math.min(200, LIMITS.itemsPerBatch);
const RESTORE_BATCH_CHARS = 4 * 1024 * 1024;
/** How often a client away from its home server looks whether it is back. */
const HOME_PROBE_INTERVAL_MS = 60_000;

/** What a node says of a session: it works and accepts it, it refuses it, or it gives no answer. */
type ProbeAnswer = 'ok' | 'unreachable' | 'rejected';

/** Tokens go only over TLS (or to this machine), whatever a server lists. */
function isNodeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.origin !== url) return false;
    return u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/** The node itself is at fault, or something else answered in its place (a proxy's error page). */
function isNodeFailure(e: unknown): boolean {
  return e instanceof NetworkError || (e instanceof ApiError && e.code === 'internal');
}

/** The same id for the same lost version, so two clients saving it make one copy. */
async function conflictCopyId(id: string, revision: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8Encode(`arx/conflict/${id}/${revision}`));
  const hex = toHex(new Uint8Array(digest));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Runs async tasks one at a time, in call order. */
class Queue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

export class Vault {
  private state: PersistedVault;
  private userKey: SymmetricKey | null = null;
  private entries = new Map<string, VaultEntry>();
  private problems = new Map<string, ItemProblem>();
  private listeners = new Set<() => void>();
  private queue = new Queue();
  private syncing = false;
  private lastSyncAt: number | null = null;
  private syncError: string | null = null;
  private sessionRejected = false;
  private current: VaultSnapshot;
  private apiClient: ApiClient | null = null;
  private lastHomeProbe = 0;

  private constructor(
    private readonly opts: VaultOptions,
    state: PersistedVault | null,
  ) {
    this.state = state ?? { v: 1, serverUrl: opts.defaultServerUrl, email: '', session: null };
    this.current = this.buildSnapshot();
  }

  static async open(opts: VaultOptions): Promise<Vault> {
    return new Vault(opts, await opts.storage.load());
  }

  // ------------------------------------------------------------------------------------- observing

  snapshot(): VaultSnapshot {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private buildSnapshot(): VaultSnapshot {
    const entries = [...this.entries.values()].sort((a, b) => collator.compare(a.item.name, b.item.name));
    return {
      status: this.status,
      serverUrl: this.state.serverUrl,
      activeUrl: this.activeUrl,
      nodes: this.state.nodes ?? [],
      email: this.state.email,
      account: this.state.session?.account ?? null,
      entries,
      problems: [...this.problems.values()],
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt,
      syncError: this.syncError,
      sessionRejected: this.sessionRejected,
    };
  }

  private emit(): void {
    this.current = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        console.error('vault listener failed', e);
      }
    }
  }

  get status(): VaultStatus {
    if (!this.state.session) return 'logged-out';
    return this.userKey ? 'unlocked' : 'locked';
  }

  getEntry(id: string): VaultEntry | undefined {
    return this.entries.get(id);
  }

  private get activeUrl(): string {
    return this.state.activeUrl ?? this.state.serverUrl;
  }

  /** API client bound to the current session and node. Prefer `call`, which survives a node's failure. */
  api(): ApiClient {
    const session = this.requireSession();
    this.apiClient ??= new ApiClient(this.activeUrl, session.token, this.opts.fetch);
    return this.apiClient;
  }

  private anonymousApi(serverUrl: string): ApiClient {
    return new ApiClient(serverUrl, null, this.opts.fetch);
  }

  private requireSession(): PersistedSession {
    if (!this.state.session) throw new ApiError(401, 'unauthorized', 'not logged in');
    return this.state.session;
  }

  private requireKey(): SymmetricKey {
    if (!this.userKey) throw new VaultLockedError();
    return this.userKey;
  }

  private async persist(): Promise<void> {
    await this.opts.storage.save(this.state);
  }

  async setServerUrl(url: string): Promise<void> {
    if (this.state.session) throw new Error('log out before changing the server');
    const next = url.trim().replace(/\/+$/, '');
    // Another cluster's nodes must not receive this login if the new server turns out to be down.
    const nodes = this.state.nodes?.includes(next) ? this.state.nodes : [];
    this.state = { ...this.state, serverUrl: next, nodes };
    delete this.state.activeUrl;
    await this.persist();
    this.emit();
  }

  // ---------------------------------------------------------------------------- session lifecycle

  async register(
    serverUrl: string,
    email: string,
    password: string,
    opts: { invite?: string; kdf?: KdfParams } = {},
  ) {
    const api = this.anonymousApi(serverUrl);
    const keys = await createAccountKeys(password, opts.kdf);
    const res = await api.register({
      email,
      authKey: keys.authKey,
      kdf: keys.kdf,
      salt: keys.salt,
      protectedUserKey: keys.protectedUserKey,
      ...(opts.invite ? { invite: opts.invite } : {}),
      device: this.opts.device,
    });
    await this.startSession(serverUrl, res.account.email, res, keys.userKey);
  }

  /**
   * Throws `ApiError` with code `two_factor_required` when the account has 2FA and neither `totp` nor
   * `recoveryCode` was given; call again with one of them.
   */
  async login(
    serverUrl: string,
    email: string,
    password: string,
    opts: { totp?: string; recoveryCode?: string } = {},
  ): Promise<void> {
    // Nodes of the cluster this server is known to belong to can stand in for it; nobody else may.
    const home = serverUrl.trim().replace(/\/+$/, '');
    const nodes = this.state.nodes ?? [];
    const targets = nodes.includes(home) ? [home, ...nodes.filter((n) => n !== home)] : [home];
    for (const [i, target] of targets.entries()) {
      try {
        const api = this.anonymousApi(target);
        const pre = await api.prelogin(email);
        assertKdfStrength(pre.kdf);
        const { authKey, wrapKey } = await derivePasswordKeys(password, pre.salt, pre.kdf);
        const res = await api.login({
          email,
          authKey,
          ...(opts.totp ? { totp: opts.totp } : {}),
          ...(opts.recoveryCode ? { recoveryCode: opts.recoveryCode } : {}),
          device: this.opts.device,
        });
        const userKey = await unwrapUserKey(wrapKey, res.account.protectedUserKey);
        await this.startSession(home, res.account.email, res, userKey, target);
        return;
      } catch (e) {
        if (i === targets.length - 1 || !isNodeFailure(e) || this.state.session) throw e;
      }
    }
  }

  private async startSession(
    serverUrl: string,
    email: string,
    res: { token: string; sessionId: string; account: AccountInfo },
    userKey: SymmetricKey,
    activeUrl?: string,
  ): Promise<void> {
    const home = serverUrl.trim().replace(/\/+$/, '');
    this.state = {
      v: 1,
      serverUrl: home,
      ...(activeUrl && activeUrl !== home ? { activeUrl } : {}),
      nodes: this.state.nodes?.includes(home) ? this.state.nodes : [],
      email,
      session: { token: res.token, sessionId: res.sessionId, account: res.account, revision: 0, records: {} },
    };
    this.apiClient = null;
    this.userKey = userKey;
    this.sessionRejected = false;
    this.entries.clear();
    this.problems.clear();
    await this.persist();
    this.emit();
    await this.sync();
  }

  async unlock(password: string): Promise<void> {
    const { account } = this.requireSession();
    const { wrapKey } = await derivePasswordKeys(password, account.salt, account.kdf);
    const userKey = await unwrapUserKey(wrapKey, account.protectedUserKey);
    await this.setUnlocked(userKey);
    this.sync().catch(() => undefined);
  }

  /** Restores an unlocked state from a key kept in session memory (extension service worker restart). */
  async unlockWithRawKey(raw: Uint8Array): Promise<void> {
    this.requireSession();
    await this.setUnlocked(await SymmetricKey.import(raw, { extractable: true }));
  }

  exportUserKey(): Uint8Array {
    return this.requireKey().exportRaw();
  }

  private async setUnlocked(userKey: SymmetricKey): Promise<void> {
    this.userKey = userKey;
    this.entries.clear();
    this.problems.clear();
    const session = this.requireSession();
    await Promise.all(Object.entries(session.records).map(([id, rec]) => this.decryptInto(id, rec)));
    this.emit();
  }

  lock(): void {
    if (!this.userKey && this.entries.size === 0) return;
    this.userKey = null;
    this.entries.clear();
    this.problems.clear();
    this.emit();
  }

  async logout(): Promise<void> {
    const session = this.state.session;
    if (session) {
      try {
        await new ApiClient(this.activeUrl, session.token, this.opts.fetch).logout();
      } catch {
        // The local session ends whether or not the server heard about it.
      }
    }
    this.sessionRejected = false;
    await this.dropSession();
  }

  private async dropSession(): Promise<void> {
    this.state = { ...this.state, session: null };
    delete this.state.activeUrl;
    this.apiClient = null;
    this.userKey = null;
    this.entries.clear();
    this.problems.clear();
    await this.persist();
    this.emit();
  }

  /**
   * Makes a server call. When the node in use fails or does not know the session, it moves to another node
   * that does and retries there; a 401 ends the local session only when every node says so. Until then the
   * session stays, marked as refused.
   *
   * `retry: false` is for calls that cannot be repeated blindly (password and 2FA changes): the failed node
   * may have done it, and the answer got lost. Such a call moves, then reports the failure.
   */
  async call<T>(fn: (api: ApiClient) => Promise<T>, opts: { retry?: boolean } = {}): Promise<T> {
    const session = this.requireSession();
    const from = this.activeUrl;
    try {
      const res = await fn(this.api());
      if (this.sessionRejected && this.state.session === session) {
        this.sessionRejected = false;
        this.emit();
      }
      return res;
    } catch (e) {
      const rejected = e instanceof ApiError && e.status === 401;
      if (!rejected && !isNodeFailure(e)) throw e;
      // Another call may have moved while this one was failing.
      const outcome = this.activeUrl === from ? await this.moveToAnotherNode(session, rejected) : 'moved';
      if (this.state.session !== session) throw e;
      if (outcome === 'moved') {
        this.sync().catch(() => undefined);
        if (opts.retry === false) throw e;
        return fn(this.api());
      }
      if (rejected) {
        this.sessionRejected = true;
        if (outcome === 'none') await this.dropSession();
        else this.emit();
      }
      throw e;
    }
  }

  /**
   * `moved`, or why not: `none` when every other node refused the session (or there are none), `unreachable`
   * when one that may still know it could not be asked.
   *
   * `rejected`: the node in use answered and refused the session. Then it is also asked what became of the
   * cluster. The list from the last sync is renewed only by a sync, which takes a session: a node removed
   * since would otherwise count as out of reach for good, and keep a dead session open. Nodes that joined
   * since are asked like the rest.
   */
  private async moveToAnotherNode(
    session: PersistedSession,
    rejected: boolean,
  ): Promise<'moved' | 'unreachable' | 'none'> {
    const answers = new Map<string, ProbeAnswer>();
    const ask = async () => {
      const urls = [...new Set([this.state.serverUrl, ...(this.state.nodes ?? [])])].filter(
        (url) => url !== this.activeUrl && !answers.has(url),
      );
      const got = await Promise.all(urls.map((url) => this.probe(url, session.token)));
      for (const [i, url] of urls.entries()) answers.set(url, got[i] ?? 'unreachable');
    };
    const live = () => [...answers].find(([, answer]) => answer === 'ok')?.[0];
    await ask();
    let removed: readonly string[] = [];
    if (rejected && !live()) {
      const cluster = await this.clusterNow();
      if (cluster && this.state.session === session) {
        removed = cluster.removed;
        const known = (this.state.nodes ?? []).filter((url) => !removed.includes(url));
        this.state.nodes = [...known, ...cluster.nodes.filter((url) => !known.includes(url))];
        await ask();
      }
    }
    const url = live();
    if (url && this.state.session === session) {
      await this.moveTo(url, session);
      return 'moved';
    }
    // A removed node comes back only empty: it has nothing to say about this session any more.
    const waiting = [...answers].some(
      ([node, answer]) => answer === 'unreachable' && !removed.includes(node),
    );
    return waiting ? 'unreachable' : 'none';
  }

  /**
   * The cluster as the node in use sees it now: its nodes, and the addresses taken out of it. `null` if the
   * node does not say, or has just started and may itself be behind.
   */
  private async clusterNow(): Promise<{ nodes: string[]; removed: string[] } | null> {
    try {
      const info = await new ApiClient(this.activeUrl, null, this.opts.fetch, PROBE_TIMEOUT_MS).info();
      if (info.synced === false) return null;
      return { nodes: info.nodes?.filter(isNodeUrl) ?? [], removed: info.removed ?? [] };
    } catch {
      return null;
    }
  }

  /** Whether a node works and accepts this session. One still catching up after a restart is not ready. */
  private async probe(url: string, token: string): Promise<ProbeAnswer> {
    const api = new ApiClient(url, token, this.opts.fetch, PROBE_TIMEOUT_MS);
    try {
      const [info] = await Promise.all([api.info(), api.account()]);
      return info.synced === false ? 'unreachable' : 'ok';
    } catch (e) {
      return e instanceof ApiError && e.status === 401 ? 'rejected' : 'unreachable';
    }
  }

  private async moveTo(url: string, session: PersistedSession): Promise<void> {
    if (url === this.state.serverUrl) delete this.state.activeUrl;
    else this.state.activeUrl = url;
    this.apiClient = null;
    this.sessionRejected = false;
    this.lastHomeProbe = this.now();
    // The cursor counts this node's own feed. The next sync replaces the cache with the new node's view,
    // and gives that node what only the cache has.
    session.revision = 0;
    session.stranded = { ...session.stranded };
    for (const [id, record] of Object.entries(session.records)) {
      const kept = session.stranded[id];
      if (!kept || kept.revision < record.revision) session.stranded[id] = record;
    }
    await this.persist();
    this.emit();
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private async returnHomeIfBack(session: PersistedSession): Promise<void> {
    const home = this.state.serverUrl;
    if (this.activeUrl === home || !this.state.nodes?.includes(home)) return;
    if (this.now() - this.lastHomeProbe < HOME_PROBE_INTERVAL_MS) return;
    this.lastHomeProbe = this.now();
    if ((await this.probe(home, session.token)) === 'ok' && this.state.session === session) {
      await this.moveTo(home, session);
    }
  }

  // ------------------------------------------------------------------------------------- password

  /** Derives the auth key for the current account; throws `WrongPasswordError` if the password is wrong. */
  async authKeyFor(password: string): Promise<string> {
    const { account } = this.requireSession();
    const { authKey, wrapKey } = await derivePasswordKeys(password, account.salt, account.kdf);
    await unwrapUserKey(wrapKey, account.protectedUserKey);
    return authKey;
  }

  /** Re-reads the account (after 2FA changes made through `api()`). */
  async refreshAccount(): Promise<void> {
    const account = await this.call((api) => api.account());
    const session = this.requireSession();
    session.account = account;
    await this.persist();
    this.emit();
  }

  async verifyPassword(password: string): Promise<boolean> {
    try {
      await this.authKeyFor(password);
      return true;
    } catch {
      return false;
    }
  }

  async changePassword(currentPassword: string, newPassword: string, kdf?: KdfParams): Promise<void> {
    const userKey = this.requireKey();
    const authKey = await this.authKeyFor(currentPassword);
    const next = await rewrapUserKey(userKey, newPassword, kdf);
    await this.call(
      (api) =>
        api.changePassword({
          authKey,
          newAuthKey: next.authKey,
          newKdf: next.kdf,
          newSalt: next.salt,
          newProtectedUserKey: next.protectedUserKey,
        }),
      { retry: false },
    );
    const session = this.requireSession();
    session.account = {
      ...session.account,
      kdf: next.kdf,
      salt: next.salt,
      protectedUserKey: next.protectedUserKey,
    };
    await this.persist();
    this.emit();
  }

  /**
   * Replaces the user key and re-encrypts every item with it. Other sessions are ended by the server.
   * Refuses while some records cannot be decrypted: they would be lost.
   */
  async rotateUserKey(password: string): Promise<void> {
    this.requireKey();
    if (this.problems.size > 0) throw new Error('some items cannot be decrypted; rotation would lose them');
    const authKey = await this.authKeyFor(password);
    await this.queue.run(async () => {
      await this.syncNow();
      const session = this.requireSession();
      const newKey = await SymmetricKey.generate({ extractable: true });
      const wrapped = await rewrapUserKey(newKey, password, session.account.kdf);
      const items = await Promise.all(
        [...this.entries.values()].map(async (e) => ({
          id: e.id,
          data: await newKey.encryptJson(e.item, itemAad(session.account.id, e.id)),
        })),
      );
      await this.call(
        (api) =>
          api.rotateKey({
            authKey,
            newAuthKey: wrapped.authKey,
            newKdf: wrapped.kdf,
            newSalt: wrapped.salt,
            newProtectedUserKey: wrapped.protectedUserKey,
            items,
          }),
        { retry: false },
      );
      // The server keeps this session but rewrote every record: start over from a full sync.
      session.account = {
        ...session.account,
        kdf: wrapped.kdf,
        salt: wrapped.salt,
        protectedUserKey: wrapped.protectedUserKey,
      };
      session.revision = 0;
      session.records = {};
      this.userKey = newKey;
      this.entries.clear();
      await this.syncNow();
    });
  }

  // ------------------------------------------------------------------------------------------ sync

  async sync(): Promise<void> {
    if (!this.state.session) return;
    await this.queue.run(() => this.syncNow());
  }

  private async syncNow(): Promise<void> {
    const session = this.state.session;
    if (!session) return;
    this.syncing = true;
    this.emit();
    try {
      await this.returnHomeIfBack(session);
      let asked = '';
      const res = await this.call((api) => {
        asked = this.activeUrl;
        return api.sync(session.revision);
      });
      if (this.state.session !== session) return;
      // Another call moved to another node meanwhile. This answer is no use there, and its cursor even less.
      if (asked !== this.activeUrl) return;
      await this.applySync(session, res);
      if (res.protectedUserKey !== session.account.protectedUserKey) {
        // The password or the key changed while this session survived: this client did it and never heard
        // the answer. Pick up the new wrapping, salt and KDF, and open the vault again with them.
        session.account = await this.call((api) => api.account());
        delete session.stranded;
        this.lock();
      } else {
        let conflicts = res.conflicts;
        if (session.stranded && (await this.sendStranded(session))) {
          // What came of them: some may have lost to a version here, and wait as conflicts.
          const after = await this.call((api) => api.sync(session.revision));
          await this.applySync(session, after);
          conflicts = after.conflicts;
        }
        if (conflicts) await this.saveConflictCopies(session, conflicts);
      }
      await this.persist();
      this.lastSyncAt = Date.now();
      this.syncError = null;
    } catch (e) {
      this.syncError = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      this.syncing = false;
      this.emit();
    }
  }

  private async applySync(session: PersistedSession, res: SyncResponse): Promise<void> {
    if (res.full) {
      session.records = {};
      this.entries.clear();
      this.problems.clear();
    }
    for (const record of res.items) await this.applyRecord(record);
    session.revision = res.revision;
    this.state.nodes = res.nodes?.filter(isNodeUrl) ?? [];
  }

  /**
   * Gives the node this client moved to the versions of the node it left, wherever they differ from its own.
   * The node merges them like any replicated version, so nothing is overwritten blindly and a concurrent edit
   * ends up as a conflict. Ciphertext travels as it is, so this works locked, too. Returns whether anything
   * was sent; a failed node stops it, for the next sync to go on.
   */
  private async sendStranded(session: PersistedSession): Promise<boolean> {
    let sent = false;
    let batch: RestoreItemsRequest['items'] = [];
    let chars = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      const items = batch;
      batch = [];
      chars = 0;
      try {
        await this.call((api) => api.restoreItems({ items }));
        sent = true;
      } catch (e) {
        const temporary =
          !(e instanceof ApiError) || e.status === 401 || e.code === 'rate_limited' || isNodeFailure(e);
        if (temporary) throw e;
        // The node will not take these, ever. The rest may still be fine.
        console.warn('could not restore cached items', e);
      }
      for (const item of items) delete session.stranded?.[item.id];
    };
    for (const [id, record] of Object.entries(session.stranded ?? {})) {
      if (session.records[id]?.revision === record.revision) {
        delete session.stranded?.[id];
        continue;
      }
      if (batch.length >= RESTORE_BATCH_ITEMS || chars >= RESTORE_BATCH_CHARS) await flush();
      batch.push({
        id,
        revision: record.revision,
        data: record.data,
        updatedAt: record.updatedAt,
        vv: record.vv ?? {},
        keyEpoch: record.keyEpoch ?? 0,
      });
      chars += record.data.length;
    }
    await flush();
    delete session.stranded;
    return sent;
  }

  /**
   * Saves versions that lost to a concurrent edit on another node as separate items. It takes the key, so a
   * locked client leaves them for later; a failure leaves them for the next sync.
   */
  private async saveConflictCopies(session: PersistedSession, conflicts: ItemConflict[]): Promise<void> {
    const key = this.userKey;
    if (!key) return;
    for (const conflict of conflicts) {
      try {
        const aad = itemAad(session.account.id, conflict.id);
        const lost = VaultItem.parse(await key.decryptJson(conflict.data, aad));
        let copy: { id: string; data: string } | null = null;
        // Folders hold no secrets: the winning one is enough.
        if (lost.type !== 'folder') {
          const id = await conflictCopyId(conflict.id, conflict.revision);
          const when = new Date(Math.floor(conflict.revision / 1024)).toISOString();
          const name = `${lost.name} (конфликт ${when.slice(0, 10)} ${when.slice(11, 16)} UTC)`.slice(
            0,
            1000,
          );
          copy = { id, data: await key.encryptJson({ ...lost, name }, itemAad(session.account.id, id)) };
        }
        const res = await this.call((api) => api.resolveConflict(conflict.id, conflict.revision, { copy }));
        if (res.item) await this.applyRecord(res.item);
      } catch (e) {
        console.warn('could not save a conflict copy', e);
      }
    }
  }

  private async applyRecord(record: ItemRecord): Promise<void> {
    const session = this.requireSession();
    const known = session.records[record.id];
    if (known && known.revision > record.revision) return;
    if (record.data === null) {
      delete session.records[record.id];
      this.entries.delete(record.id);
      this.problems.delete(record.id);
      return;
    }
    const cached: CachedRecord = {
      revision: record.revision,
      data: record.data,
      updatedAt: record.updatedAt,
      vv: record.vv,
      keyEpoch: record.keyEpoch,
    };
    session.records[record.id] = cached;
    if (this.userKey) await this.decryptInto(record.id, cached);
  }

  private async decryptInto(id: string, record: CachedRecord): Promise<void> {
    const key = this.userKey;
    const session = this.state.session;
    if (!key || !session) return;
    try {
      const json = await key.decryptJson(record.data, itemAad(session.account.id, id));
      const item = VaultItem.parse(json);
      this.entries.set(id, { id, revision: record.revision, item });
      this.problems.delete(id);
    } catch (e) {
      this.entries.delete(id);
      this.problems.set(id, { id, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ------------------------------------------------------------------------------------- mutations

  /** Creates (no `id`) or updates an item. Throws `ConflictError` if another device changed it first. */
  async save(item: VaultItem, id?: string): Promise<VaultEntry> {
    const key = this.requireKey();
    return this.queue.run(async () => {
      const session = this.requireSession();
      const itemId = id ?? crypto.randomUUID();
      const known = id ? session.records[id] : undefined;
      if (id && !known) throw new Error('unknown item');
      const value = VaultItem.parse({ ...item, updatedAt: nowIso() });
      const data = await key.encryptJson(value, itemAad(session.account.id, itemId));
      if (data.length > LIMITS.itemDataMaxChars) throw new Error('item is too large');
      try {
        const res = await this.call((api) =>
          api.putItem(itemId, { data, baseRevision: known?.revision ?? null }),
        );
        await this.applyRecord(res.item);
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'conflict')) throw e;
        if (e.body?.current) await this.applyRecord(e.body.current);
        // A node took the edit and failed before answering, and the retry met its own write replicated.
        if (e.body?.current?.data !== data) {
          this.emit();
          throw new ConflictError();
        }
      }
      await this.persist();
      this.emit();
      return (
        this.entries.get(itemId) ?? {
          id: itemId,
          revision: session.records[itemId]?.revision ?? 0,
          item: value,
        }
      );
    });
  }

  /** Deletes permanently. Use `save` with `trashedAt` for the recoverable trash. */
  async remove(id: string): Promise<void> {
    this.requireKey();
    await this.queue.run(async () => {
      const session = this.requireSession();
      const known = session.records[id];
      if (!known) return;
      if (session.stranded) delete session.stranded[id];
      try {
        const res = await this.call((api) => api.deleteItem(id, known.revision));
        await this.applyRecord(res.item);
      } catch (e) {
        if (e instanceof ApiError && e.code === 'not_found') {
          await this.applyRecord({ id, revision: known.revision + 1, data: null, updatedAt: nowIso() });
        } else if (e instanceof ApiError && e.code === 'conflict') {
          if (e.body?.current) await this.applyRecord(e.body.current);
          this.emit();
          throw new ConflictError();
        } else {
          throw e;
        }
      }
      await this.persist();
      this.emit();
    });
  }

  async trash(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.item.type === 'folder') return;
    await this.save({ ...entry.item, trashedAt: nowIso() }, id);
  }

  async restore(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.item.type === 'folder') return;
    await this.save({ ...entry.item, trashedAt: null }, id);
  }

  /**
   * Creates many items at once (import). Returns how many were stored. `sourceIds` are the ids the items had
   * where they came from, in the same order: links between the items (folder, a server's SSH key) follow
   * them to the new ids.
   */
  async importItems(
    items: VaultItem[],
    onProgress?: (done: number) => void,
    sourceIds?: readonly string[],
  ): Promise<number> {
    const key = this.requireKey();
    return this.queue.run(async () => {
      const session = this.requireSession();
      const ids = items.map(() => crypto.randomUUID());
      const linked = sourceIds ? relinkItems(items, sourceIds, ids) : items;
      let done = 0;
      for (let i = 0; i < items.length; i += LIMITS.itemsPerBatch / 2) {
        const chunk = linked.slice(i, i + LIMITS.itemsPerBatch / 2);
        const payload = await Promise.all(
          chunk.map(async (item, j) => {
            const id = ids[i + j] ?? crypto.randomUUID();
            const value = VaultItem.parse(item);
            return { id, data: await key.encryptJson(value, itemAad(session.account.id, id)) };
          }),
        );
        const res = await this.call((api) => api.batchCreate({ items: payload }));
        for (const record of res.items) await this.applyRecord(record);
        done += chunk.length;
        onProgress?.(done);
        await this.persist();
        this.emit();
      }
      return done;
    });
  }
}
