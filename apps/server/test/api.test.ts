import { describe, expect, test } from 'bun:test';
import {
  ApiError,
  base32Decode,
  ConflictError,
  type LoginItem,
  MemoryStorage,
  newLogin,
  newNote,
  totpCode,
  Vault,
  WrongPasswordError,
} from '@arx/core';
import { FAST_KDF, makeServer, makeVault, SERVER } from './harness.ts';

const EMAIL = 'me@example.com';
const PASSWORD = 'correct horse battery staple';

async function registered(over = {}) {
  const server = makeServer(over);
  const vault = await makeVault(server, 'laptop');
  await vault.register(SERVER, EMAIL, PASSWORD, { kdf: FAST_KDF });
  return { server, vault };
}

function call(
  server: ReturnType<typeof makeServer>,
  path: string,
  init: RequestInit & { token?: string } = {},
) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set('authorization', `Bearer ${init.token}`);
  if (init.body) headers.set('content-type', 'application/json');
  return server.fetch(`${SERVER}${path}`, { ...init, headers });
}

describe('registration and login', () => {
  test('register → unlocked empty vault; the server stores no plaintext', async () => {
    const { server, vault } = await registered();
    expect(vault.snapshot().status).toBe('unlocked');
    await vault.save(
      newLogin({
        name: 'GitHub',
        login: { username: 'octo', password: 's3cret-P@ss', uris: [{ uri: 'https://github.com' }] },
      }),
    );
    const dump =
      JSON.stringify(server.store.db.query('SELECT * FROM items').all()) +
      JSON.stringify(server.store.db.query('SELECT * FROM users').all());
    for (const plain of ['GitHub', 'octo', 's3cret-P@ss', 'github.com', PASSWORD])
      expect(dump).not.toContain(plain);
  });

  test('login on a second device sees the same items; lock and unlock', async () => {
    const { server, vault } = await registered();
    await vault.save(newLogin({ name: 'A', login: { password: 'pa' } }));
    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);
    expect(phone.snapshot().entries.map((e) => e.item.name)).toEqual(['A']);
    phone.lock();
    expect(phone.snapshot()).toMatchObject({ status: 'locked', entries: [] });
    await expect(phone.unlock('wrong')).rejects.toBeInstanceOf(WrongPasswordError);
    await phone.unlock(PASSWORD);
    expect(phone.snapshot().entries).toHaveLength(1);
  });

  test('wrong password and unknown e-mail look the same', async () => {
    const { server } = await registered();
    const v = await makeVault(server);
    const a = await v.login(SERVER, EMAIL, 'nope').catch((e) => e);
    const b = await v.login(SERVER, 'ghost@example.com', 'nope').catch((e) => e);
    expect(a).toBeInstanceOf(ApiError);
    expect(a.code).toBe('invalid_credentials');
    expect(b.code).toBe('invalid_credentials');
  });

  test('prelogin for an unknown e-mail returns a stable fake salt', async () => {
    const { server } = await registered();
    const ask = async (email: string) =>
      (await call(server, '/api/auth/prelogin', { method: 'POST', body: JSON.stringify({ email }) })).json();
    const x = await ask('ghost@example.com');
    expect(x.salt).toEqual((await ask('Ghost@Example.com')).salt);
    expect(x.salt).not.toEqual((await ask(EMAIL)).salt);
    expect(x.kdf.type).toBe('argon2id');
  });

  test('the same e-mail cannot register twice', async () => {
    const { server } = await registered();
    const v = await makeVault(server);
    const err = await v.register(SERVER, 'ME@example.com', 'x', { kdf: FAST_KDF }).catch((e) => e);
    expect(err.code).toBe('email_taken');
  });

  test('login is rate-limited per account after repeated failures', async () => {
    const { server } = await registered();
    const v = await makeVault(server);
    for (let i = 0; i < 10; i++) await v.login(SERVER, EMAIL, `wrong-${i}`).catch(() => {});
    const err = await v.login(SERVER, EMAIL, PASSWORD).catch((e) => e);
    expect(err.code).toBe('rate_limited');
    server.clock.now += 16 * 60_000;
    await v.login(SERVER, EMAIL, PASSWORD);
    expect(v.snapshot().status).toBe('unlocked');
  });
});

describe('signup modes', () => {
  test('invite mode needs a valid, unused invite', async () => {
    const server = makeServer({ signup: 'invite' });
    const v = await makeVault(server);
    expect((await v.register(SERVER, 'a@x.io', 'p', { kdf: FAST_KDF }).catch((e) => e)).code).toBe(
      'invalid_invite',
    );
    const code = 'abc123';
    const t = new Date();
    server.store.insertInvite(
      new Bun.CryptoHasher('sha256').update(code).digest('hex'),
      null,
      t.toISOString(),
      new Date(t.getTime() + 60_000).toISOString(),
    );
    await v.register(SERVER, 'a@x.io', 'p', { kdf: FAST_KDF, invite: code });
    const w = await makeVault(server);
    expect(
      (await w.register(SERVER, 'b@x.io', 'p', { kdf: FAST_KDF, invite: code }).catch((e) => e)).code,
    ).toBe('invalid_invite');
  });

  test('closed mode: only the first account, with an admin invite; then nobody', async () => {
    const server = makeServer({ signup: 'closed' });
    const invite = (code: string) => {
      const t = new Date();
      server.store.insertInvite(
        new Bun.CryptoHasher('sha256').update(code).digest('hex'),
        null,
        t.toISOString(),
        new Date(t.getTime() + 60_000).toISOString(),
      );
    };
    const info = async () => ((await (await call(server, '/api/info')).json()) as { signup: string }).signup;

    // Bootstrap: no accounts yet, so the owner can register with a CLI invite (and only with one).
    expect(await info()).toBe('invite');
    const v = await makeVault(server);
    expect((await v.register(SERVER, 'a@x.io', 'p', { kdf: FAST_KDF }).catch((e) => e)).code).toBe(
      'invalid_invite',
    );
    invite('first');
    await v.register(SERVER, 'a@x.io', 'p', { kdf: FAST_KDF, invite: 'first' });

    // From now on closed, even with a valid invite.
    expect(await info()).toBe('closed');
    invite('second');
    const w = await makeVault(server);
    expect(
      (await w.register(SERVER, 'b@x.io', 'p', { kdf: FAST_KDF, invite: 'second' }).catch((e) => e)).code,
    ).toBe('signup_closed');
  });

  test('plain http through the proxy is redirected to https', async () => {
    const server = makeServer({ trustProxy: true, publicUrl: 'https://arx.example.com' });
    const res = await call(server, '/api/info?x=1', { headers: { 'x-forwarded-proto': 'http' } });
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('https://arx.example.com/api/info?x=1');
    const ok = await call(server, '/api/info', { headers: { 'x-forwarded-proto': 'https' } });
    expect(ok.status).toBe(200);
  });

  test('weak KDF is refused by the server too', async () => {
    const server = makeServer();
    const res = await call(server, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'a@x.io',
        authKey: 'A'.repeat(43),
        kdf: { ...FAST_KDF, memoryKiB: 1024 },
        salt: 'A'.repeat(22),
        protectedUserKey: `1.${'A'.repeat(16)}.${'A'.repeat(30)}`,
        device: { name: 'x', type: 'web' },
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain('kdf.memoryKiB');
  });
});

describe('sync and conflicts', () => {
  test('incremental sync carries creates, updates and deletes', async () => {
    const { server, vault } = await registered();
    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);

    const a = await vault.save(newLogin({ name: 'A' }));
    const b = await vault.save(newNote({ name: 'B', notes: 'body' }));
    await phone.sync();
    expect(phone.snapshot().entries.map((e) => e.item.name)).toEqual(['A', 'B']);

    await vault.save({ ...(a.item as LoginItem), name: 'A2' }, a.id);
    await vault.remove(b.id);
    await phone.sync();
    expect(phone.snapshot().entries.map((e) => e.item.name)).toEqual(['A2']);
  });

  test('editing a stale copy raises ConflictError and refreshes the item', async () => {
    const { server, vault } = await registered();
    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);
    const a = await vault.save(newLogin({ name: 'A' }));
    await phone.sync();
    await vault.save({ ...(a.item as LoginItem), name: 'from laptop' }, a.id);
    const stale = phone.getEntry(a.id);
    const err = await phone.save({ ...(stale?.item as LoginItem), name: 'from phone' }, a.id).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(phone.getEntry(a.id)?.item.name).toBe('from laptop');
  });

  test('trash and restore', async () => {
    const { vault } = await registered();
    const a = await vault.save(newLogin({ name: 'A' }));
    await vault.trash(a.id);
    expect(vault.getEntry(a.id)?.item.trashedAt).toBeTruthy();
    await vault.restore(a.id);
    expect(vault.getEntry(a.id)?.item.trashedAt).toBeNull();
  });

  test('bulk import in batches', async () => {
    const { server, vault } = await registered();
    const items = Array.from({ length: 1234 }, (_, i) =>
      newLogin({ name: `site ${i}`, login: { password: `p${i}` } }),
    );
    let progress = 0;
    expect(
      await vault.importItems(items, (n) => {
        progress = n;
      }),
    ).toBe(1234);
    expect(progress).toBe(1234);
    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);
    expect(phone.snapshot().entries).toHaveLength(1234);
  });

  test("another user's items are invisible, and ids are per user", async () => {
    const { server, vault } = await registered();
    const a = await vault.save(newLogin({ name: 'mine' }));
    const other = await makeVault(server);
    await other.register(SERVER, 'other@example.com', 'pw', { kdf: FAST_KDF });
    expect(other.snapshot().entries).toHaveLength(0);
    // A PUT on the same id by the other account creates their own record; ours is untouched.
    const res = await other
      .api()
      .putItem(a.id, { data: `1.${'A'.repeat(16)}.${'A'.repeat(30)}`, baseRevision: null });
    expect(res.item.revision).toBeGreaterThan(0);
    await vault.sync();
    expect(vault.getEntry(a.id)?.item.name).toBe('mine');
    expect(vault.snapshot().entries).toHaveLength(1);
  });

  test('requests validate ids, revisions and bodies', async () => {
    const { server } = await registered();
    const token = `arx_${'A'.repeat(43)}`;
    expect((await call(server, '/api/sync', { token })).status).toBe(401);
    expect((await call(server, '/api/sync')).status).toBe(401);
    expect((await call(server, '/api/nope')).status).toBe(404);
    const bad = await call(server, '/api/auth/login', { method: 'POST', body: '{"email":"x"}' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('bad_request');
  });
});

describe('account security', () => {
  test('password change: old password stops working, other sessions end, data stays', async () => {
    const { server, vault } = await registered();
    await vault.save(newLogin({ name: 'keep me' }));
    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);

    await vault.changePassword(PASSWORD, 'new password', FAST_KDF);
    vault.lock();
    await expect(vault.unlock(PASSWORD)).rejects.toBeInstanceOf(WrongPasswordError);
    await vault.unlock('new password');
    expect(vault.snapshot().entries).toHaveLength(1);

    await expect(phone.sync()).rejects.toBeInstanceOf(ApiError);
    expect(phone.snapshot().status).toBe('logged-out');
    await phone.login(SERVER, EMAIL, 'new password');
    expect(phone.snapshot().entries.map((e) => e.item.name)).toEqual(['keep me']);
  });

  test('key rotation re-encrypts everything under a new key', async () => {
    const { server, vault } = await registered();
    await vault.save(newLogin({ name: 'one' }));
    await vault.save(newNote({ name: 'two' }));
    const before = server.store.db.query('SELECT data FROM items ORDER BY id').all();
    const keyBefore = vault.exportUserKey();
    await vault.rotateUserKey(PASSWORD);
    expect(vault.exportUserKey()).not.toEqual(keyBefore);
    expect(server.store.db.query('SELECT data FROM items ORDER BY id').all()).not.toEqual(before);
    const fresh = await makeVault(server);
    await fresh.login(SERVER, EMAIL, PASSWORD);
    expect(fresh.snapshot().entries.map((e) => e.item.name)).toEqual(['one', 'two']);
  });

  test('two-factor login with TOTP, replay refused, recovery code turns it off', async () => {
    const { server, vault } = await registered();
    const api = vault.api();
    const setup = await api.twoFactorSetup(await vault.authKeyFor(PASSWORD));
    const config = {
      kind: 'totp' as const,
      secret: base32Decode(setup.secret),
      algorithm: 'SHA1' as const,
      digits: 6,
      period: 30,
    };
    const { recoveryCode } = await api.twoFactorEnable(await totpCode(config, server.clock.now));
    expect(recoveryCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);

    const phone = await makeVault(server, 'phone');
    const need = await phone.login(SERVER, EMAIL, PASSWORD).catch((e) => e);
    expect(need.code).toBe('two_factor_required');

    // The code used for enabling is spent; the next step works once.
    server.clock.now += 30_000;
    const code = await totpCode(config, server.clock.now);
    await phone.login(SERVER, EMAIL, PASSWORD, { totp: code });
    expect(phone.snapshot().status).toBe('unlocked');
    const replay = await (await makeVault(server))
      .login(SERVER, EMAIL, PASSWORD, { totp: code })
      .catch((e) => e);
    expect(replay.code).toBe('invalid_two_factor');

    const tablet = await makeVault(server, 'tablet');
    await tablet.login(SERVER, EMAIL, PASSWORD, { recoveryCode: recoveryCode.toLowerCase() });
    expect(tablet.snapshot().account?.twoFactorEnabled).toBe(false);
  });

  test('sessions: list and revoke', async () => {
    const { server, vault } = await registered();
    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);
    const { sessions } = await vault.api().sessions();
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s) => !s.current);
    expect(other?.deviceName).toBe('phone');
    await vault.api().revokeSession(other?.id as string);
    await expect(phone.sync()).rejects.toBeInstanceOf(ApiError);
    expect(phone.snapshot().status).toBe('logged-out');
  });

  test('a device signing in and out ends no session but its own', async () => {
    const { server, vault } = await registered();
    const userId = server.store.userByEmail(EMAIL)?.id as string;
    // As many devices as one likes: a new session never pushes an older one out.
    for (let i = 0; i < 12; i++) {
      const cli = await Vault.open({
        storage: new MemoryStorage(),
        device: { name: `tool ${i}`, type: 'cli' },
        defaultServerUrl: SERVER,
        fetch: server.fetch,
      });
      await cli.login(SERVER, EMAIL, PASSWORD);
      expect(server.store.sessionsOf(userId)).toHaveLength(2);
      await cli.logout();
      expect(server.store.sessionsOf(userId).map((s) => s.device_type)).toEqual(['web']);
    }
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', syncError: null, sessionRejected: false });
  });

  test('sessions expire after 30 idle days', async () => {
    const { server, vault } = await registered();
    server.clock.now += 31 * 24 * 3600_000;
    await expect(vault.sync()).rejects.toBeInstanceOf(ApiError);
    // The server answered: the client is told the session is over, not that the server is out of reach.
    expect(vault.snapshot()).toMatchObject({ status: 'logged-out', sessionRejected: true, email: EMAIL });
    await vault.login(SERVER, EMAIL, PASSWORD);
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', syncError: null, sessionRejected: false });
  });

  test('signing out oneself is not a refused session', async () => {
    const { vault } = await registered();
    await vault.logout();
    expect(vault.snapshot()).toMatchObject({ status: 'logged-out', sessionRejected: false });
  });

  test('a sensitive action with a wrong password is 403, not a logout', async () => {
    const { server, vault } = await registered();
    const res = await call(server, '/api/account/delete', {
      method: 'POST',
      token: (vault as unknown as { state: { session: { token: string } } }).state.session.token,
      body: JSON.stringify({ authKey: 'A'.repeat(43) }),
    });
    expect(res.status).toBe(403);
    expect(vault.snapshot().status).toBe('unlocked');
  });

  test('delete account', async () => {
    const { server, vault } = await registered();
    await vault.save(newLogin({ name: 'x' }));
    await vault.api().deleteAccount(await vault.authKeyFor(PASSWORD));
    expect(server.store.db.query('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
    expect(server.store.userByEmail(EMAIL)).toBeNull();
  });
});
