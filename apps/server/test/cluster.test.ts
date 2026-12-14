/**
 * Several nodes in one process over a fake network: replication, merging, and clients moving between nodes.
 * Nothing runs on timers here; `pullAll` and `settle` stand for what the timers and pokes do in production.
 */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  ConflictError,
  type LoginItem,
  MemoryStorage,
  newLogin,
  parseTotp,
  totpCode,
  Vault,
} from '@arx/core';
import { createApp } from '../src/app.ts';
import { ClusterNode, deriveClusterKey } from '../src/cluster.ts';
import { openDatabase, Store } from '../src/db.ts';
import { RateLimiter } from '../src/ratelimit.ts';
import { sha256Hex } from '../src/secrets.ts';
import { FAST_KDF } from './harness.ts';

const SECRET = 'a-cluster-secret-long-enough-for-the-config';
const EMAIL = 'me@example.com';
const PASSWORD = 'correct horse battery staple';
const A = 'https://a.test';
const B = 'https://b.test';
const C = 'https://c.test';

type Failure = 'refused' | 'proxy-error';

class Network {
  readonly apps = new Map<string, { fetch(req: Request, ip: string | null): Promise<Response> }>();
  readonly down = new Map<string, Failure>();
  /** Links that are cut between nodes, while clients still reach both. */
  split = false;
  /** The next client request with this path prefix is carried out, but its answer never arrives. */
  loseAnswerTo: string | null = null;
  /** Holds back client requests with this path prefix until released. */
  hold: { prefix: string; release: Promise<void> } | null = null;
  requests: string[] = [];
  logs: Record<string, unknown>[] = [];
  clock = { now: Date.now() };

  fetchFor(from: 'client' | 'node'): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const origin = new URL(req.url).origin;
      const failure = this.down.get(origin);
      if (failure === 'proxy-error') return new Response('<html>tunnel error 1033</html>', { status: 530 });
      if (failure === 'refused' || (from === 'node' && this.split)) throw new TypeError('connection refused');
      const app = this.apps.get(origin);
      if (!app) throw new TypeError(`no such host ${origin}`);
      const url = new URL(req.url);
      this.requests.push(`${from} ${origin}${url.pathname}${url.search}`);
      const res = await app.fetch(req, '203.0.113.5');
      if (from === 'client' && this.hold && url.pathname.startsWith(this.hold.prefix)) {
        await this.hold.release;
      }
      if (from === 'client' && this.loseAnswerTo && url.pathname.startsWith(this.loseAnswerTo)) {
        this.loseAnswerTo = null;
        throw new TypeError('connection reset');
      }
      return res;
    }) as typeof fetch;
  }
}

interface Node {
  url: string;
  store: Store;
  cluster: ClusterNode;
}

async function addNode(net: Network, url: string, peers: string[] = [], secret = SECRET): Promise<Node> {
  const store = new Store(openDatabase(':memory:'), () => net.clock.now);
  const config = { secret, url, peers };
  const cluster = await ClusterNode.create({
    store,
    config,
    version: 'test',
    fetch: net.fetchFor('node'),
    now: () => net.clock.now,
    log: (e) => net.logs.push({ url, ...e }),
  });
  const app = createApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir: '/nonexistent',
      webDir: null,
      signup: 'open',
      trustProxy: false,
      publicUrl: url,
      production: false,
      cluster: config,
    },
    store,
    limiter: new RateLimiter(() => net.clock.now),
    serverKey: deriveClusterKey(secret, 'prelogin'),
    version: 'test',
    cluster,
    now: () => net.clock.now,
    log: () => {},
  });
  net.apps.set(url, app);
  return { url, store, cluster };
}

/** Enough rounds for everything to travel everywhere. */
async function settle(...nodes: Node[]): Promise<void> {
  for (let i = 0; i < nodes.length + 2; i++) await Promise.all(nodes.map((n) => n.cluster.sync()));
}

async function twoNodes() {
  const net = new Network();
  const a = await addNode(net, A);
  const b = await addNode(net, B, [A]);
  await settle(a, b);
  return { net, a, b };
}

function client(net: Network, name = 'laptop', server = A) {
  return Vault.open({
    storage: new MemoryStorage(),
    device: { name, type: 'web' },
    defaultServerUrl: server,
    fetch: net.fetchFor('client'),
    now: () => net.clock.now,
  });
}

async function registered(net: Network, name = 'laptop', server = A) {
  const vault = await client(net, name, server);
  await vault.register(server, EMAIL, PASSWORD, { kdf: FAST_KDF });
  return vault;
}

const names = (v: Vault) => v.snapshot().entries.map((e) => e.item.name);
const login = (name: string, password = 'pw') => newLogin({ name, login: { password } });

function itemState(store: Store) {
  return store.db
    .query('SELECT user_id, id, revision, data, key_epoch, vv FROM items ORDER BY user_id, id')
    .all();
}

describe('joining', () => {
  test('a new node gets accounts, sessions and vaults; the first node learns about it', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const vault = await registered(net);
    await vault.save(login('GitHub'));

    const b = await addNode(net, B, [A]);
    await settle(a, b);

    expect(a.cluster.nodes()).toEqual([A, B]);
    expect(b.cluster.nodes()).toEqual([A, B]);
    expect(b.store.userByEmail(EMAIL)?.id).toBe(a.store.userByEmail(EMAIL)?.id as string);
    expect(itemState(b.store)).toEqual(itemState(a.store));
    expect(b.store.sessionsOf(a.store.userByEmail(EMAIL)?.id as string)).toHaveLength(1);

    // The same password opens the account on the new node.
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);
    expect(names(phone)).toEqual(['GitHub']);
  });

  test('a node joining through one member learns the others', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const b = await addNode(net, B, [A]);
    const c = await addNode(net, C, [B]);
    await settle(a, b, c);
    for (const n of [a, b, c]) expect(n.cluster.nodes()).toEqual([A, B, C]);

    const vault = await registered(net, 'laptop', C);
    await vault.save(login('From C'));
    await settle(a, b, c);
    expect(itemState(a.store)).toEqual(itemState(c.store));
    expect(itemState(b.store)).toEqual(itemState(c.store));
  });

  test('a shared peer list may name the node itself', async () => {
    const net = new Network();
    const a = await addNode(net, A, [A, B]);
    const b = await addNode(net, B, [A, B]);
    await settle(a, b);
    expect(a.cluster.nodes()).toEqual([A, B]);
  });

  test('a node reinstalled on the same address starts over', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Keep'));
    await settle(a, b);

    const fresh = await addNode(net, B, [A]);
    await settle(a, fresh);
    expect(itemState(fresh.store)).toEqual(itemState(a.store));
    await (await client(net, 'x', B)).login(B, EMAIL, PASSWORD);
    await settle(a, fresh);

    // Its writes reach the old member too: the old id's cursor was not reused.
    const onFresh = await client(net, 'y', B);
    await onFresh.login(B, EMAIL, PASSWORD);
    await onFresh.save(login('New'));
    await settle(a, fresh);
    expect(itemState(a.store)).toEqual(itemState(fresh.store));
  });

  test('a large vault travels in pages', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const vault = await registered(net);
    await vault.importItems(Array.from({ length: 1234 }, (_, i) => login(`Item ${i}`)));
    const b = await addNode(net, B, [A]);
    await settle(a, b);
    expect(b.store.liveItemCount(b.store.userByEmail(EMAIL)?.id as string)).toBe(1234);
    expect(itemState(b.store)).toEqual(itemState(a.store));
    expect(b.store.userByEmail(EMAIL)?.vault_chars).toBe(a.store.userByEmail(EMAIL)?.vault_chars as number);
  });

  test('a removed node stays out, and clients stop being told about it', async () => {
    const { net, a, b } = await twoNodes();
    a.store.removeNode(B);
    await a.cluster.sync();
    expect(a.cluster.nodes()).toEqual([A]);
    // It is cut off, so it no longer receives anything.
    const vault = await registered(net);
    await vault.save(login('After'));
    await b.cluster.sync();
    expect(b.store.userCount()).toBe(0);
    expect(vault.snapshot().nodes).toEqual([A]);
  });
});

describe('talking between nodes', () => {
  test('without the secret a node gets nothing', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const vault = await registered(net);
    await vault.save(login('Secret'));
    const stranger = await addNode(net, B, [A], 'another-secret-just-as-long-as-the-real-one');
    await settle(stranger);
    expect(stranger.store.userCount()).toBe(0);
    expect(a.cluster.nodes()).toEqual([A]);
  });

  test('requests must be signed; the answer is encrypted and bound to the request', async () => {
    const { net, a, b } = await twoNodes();
    await registered(net);
    const raw = net.fetchFor('client');
    expect((await raw(`${A}/api/cluster/changes?since=0`)).status).toBe(401);

    let wire = '';
    const tap = await ClusterNode.create({
      store: b.store,
      config: { secret: SECRET, url: B, peers: [] },
      version: 'test',
      now: () => net.clock.now,
      log: () => {},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await net.fetchFor('node')(input, init);
        wire += await res.clone().text();
        return res;
      }) as typeof fetch,
    });
    await tap.sync();
    expect(wire).toContain('sealed');
    const user = a.store.userByEmail(EMAIL);
    expect(wire).not.toContain(user?.auth_hash as string);
    expect(wire).not.toContain(EMAIL);
  });

  test('nodes give the same fake salt, so comparing them reveals no account', async () => {
    const { net, a, b } = await twoNodes();
    await registered(net);
    await settle(a, b);
    const salt = async (url: string, email: string) => {
      const res = await net.fetchFor('client')(`${url}/api/auth/prelogin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      return ((await res.json()) as { salt: string }).salt;
    };
    expect(await salt(A, 'ghost@example.com')).toBe(await salt(B, 'ghost@example.com'));
    expect(await salt(A, EMAIL)).toBe(await salt(B, EMAIL));
  });

  test('pages of a sibling node may call its API; other pages may not', async () => {
    const { net } = await twoNodes();
    const fetchFn = net.fetchFor('client');
    const preflight = (origin: string) =>
      fetchFn(`${B}/api/sync`, { method: 'OPTIONS', headers: { origin } });
    const allowed = await preflight(A);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(A);
    expect(allowed.headers.get('access-control-allow-headers')).toContain('authorization');
    const denied = await preflight('https://evil.test');
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    const health = await fetchFn(`${B}/api/health`, { headers: { origin: A } });
    expect(health.headers.get('access-control-allow-origin')).toBe(A);
  });

  test('a node that just started says so until it has talked to its peers', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const info = async () =>
      (await (await net.fetchFor('client')(`${A}/api/info`)).json()) as { synced: boolean };
    expect((await info()).synced).toBe(false);
    await a.cluster.sync();
    expect((await info()).synced).toBe(true);
  });
});

describe('replicating changes', () => {
  test('both nodes take writes, and each sees the other’s', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);

    await laptop.save(login('Written on A'));
    await settle(a, b);
    await phone.sync();
    await phone.save(login('Written on B'));
    await settle(a, b);
    await laptop.sync();

    expect(names(laptop)).toEqual(['Written on A', 'Written on B']);
    expect(names(phone)).toEqual(['Written on A', 'Written on B']);
    expect(itemState(a.store)).toEqual(itemState(b.store));
  });

  test('edits and deletes from a replica reach a client of the other node incrementally', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    const saved = await laptop.save(login('One'));
    const other = await laptop.save(login('Two'));
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);

    await phone.save({ ...saved.item, name: 'One edited' }, saved.id);
    await phone.remove(other.id);
    await settle(a, b);
    await laptop.sync();
    expect(names(laptop)).toEqual(['One edited']);
  });

  test('a stale edit sent to the other node is refused, not applied', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    const saved = await laptop.save(login('Base'));
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);

    await phone.save({ ...saved.item, name: 'Newer' }, saved.id);
    await settle(a, b);
    await expect(laptop.save({ ...saved.item, name: 'Stale' }, saved.id)).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(names(laptop)).toEqual(['Newer']);
  });

  test('revoking a session ends it on the other node', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    const phone = await client(net, 'phone', B);
    await settle(a, b);
    await phone.login(B, EMAIL, PASSWORD);
    await settle(a, b);

    const { sessions } = await laptop.api().sessions();
    const other = sessions.find((s) => !s.current);
    await laptop.api().revokeSession(other?.id as string);
    await settle(a, b);
    await expect(phone.sync()).rejects.toThrow();
    expect(phone.snapshot().status).toBe('logged-out');
  });

  test('a session in use on one node does not expire on the other', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    await settle(a, b);
    const id = a.store.userByEmail(EMAIL)?.id as string;
    const before = b.store.sessionsOf(id)[0]?.expires_at as string;
    net.clock.now += 3600_000;
    await laptop.sync();
    await settle(a, b);
    expect((b.store.sessionsOf(id)[0]?.expires_at as string) > before).toBe(true);
  });

  test('2FA set up on one node applies on the other, and a used code stays used', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    const { uri } = await laptop.api().twoFactorSetup(await laptop.authKeyFor(PASSWORD));
    const totp = parseTotp(uri);
    const code = await totpCode(totp, net.clock.now);
    await laptop.api().twoFactorEnable(code);
    await settle(a, b);

    const phone = await client(net, 'phone', B);
    const err = await phone.login(B, EMAIL, PASSWORD).catch((e) => e);
    expect(err.code).toBe('two_factor_required');
    const used = await phone.login(B, EMAIL, PASSWORD, { totp: code }).catch((e) => e);
    expect(used.code).toBe('invalid_two_factor');

    net.clock.now += 30_000;
    const next = await totpCode(totp, net.clock.now);
    await phone.login(B, EMAIL, PASSWORD, { totp: next });
    await settle(a, b);
    const again = await (await client(net, 'tablet', A))
      .login(A, EMAIL, PASSWORD, { totp: next })
      .catch((e) => e);
    expect(again.code).toBe('invalid_two_factor');
  });

  test('deleting an account on one node deletes it everywhere, for good', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    await laptop.save(login('Gone'));
    await settle(a, b);
    const id = a.store.userByEmail(EMAIL)?.id as string;

    // The other node writes meanwhile; its write must not bring the account back.
    net.split = true;
    b.store.writeItem(id, crypto.randomUUID(), 'late', new Date(net.clock.now).toISOString());
    await laptop.api().deleteAccount(await laptop.authKeyFor(PASSWORD));
    net.split = false;
    await settle(a, b);
    expect(a.store.userById(id)).toBeNull();
    expect(b.store.userById(id)).toBeNull();
    expect(b.store.db.query('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
  });

  test('an invite used on one node is used on the other', async () => {
    const { net, a, b } = await twoNodes();
    const t = new Date(net.clock.now);
    a.store.insertInvite(
      sha256Hex('code'),
      'note',
      t.toISOString(),
      new Date(net.clock.now + 60_000).toISOString(),
    );
    await settle(a, b);
    expect(b.store.invite(sha256Hex('code'))?.note).toBe('note');
    expect(b.store.consumeInvite(sha256Hex('code'), EMAIL, t.toISOString())).toBe(true);
    await settle(a, b);
    expect(a.store.consumeInvite(sha256Hex('code'), 'x@x.io', t.toISOString())).toBe(false);
  });
});

describe('a client when a node fails', () => {
  test('it learns the other nodes from the one it was given', async () => {
    const { net, a, b } = await twoNodes();
    await settle(a, b);
    const vault = await registered(net);
    expect(vault.snapshot().nodes).toEqual([A, B]);
    expect(vault.snapshot().serverUrl).toBe(A);
    expect(vault.snapshot().activeUrl).toBe(A);
  });

  for (const failure of ['refused', 'proxy-error'] as Failure[]) {
    test(`it moves to another node and keeps working (${failure})`, async () => {
      const { net, a, b } = await twoNodes();
      const vault = await registered(net);
      const saved = await vault.save(login('Before'));
      await settle(a, b);

      net.down.set(A, failure);
      // No login, no lost state: the same call just succeeds, on the other node.
      await vault.save({ ...saved.item, name: 'After' }, saved.id);
      expect(vault.snapshot().activeUrl).toBe(B);
      expect(vault.snapshot().serverUrl).toBe(A);
      expect(names(vault)).toEqual(['After']);
      await vault.sync();
      expect(vault.snapshot().syncError).toBeNull();
      expect(names(vault)).toEqual(['After']);
      expect(b.store.liveItemCount(b.store.userByEmail(EMAIL)?.id as string)).toBe(1);
    });
  }

  test('a sync moves too, and the cache is the new node’s view', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('One'));
    await settle(a, b);
    net.down.set(A, 'refused');
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({ activeUrl: B, syncError: null });
    expect(names(vault)).toEqual(['One']);
  });

  test('it goes home when the failed node is back, and that node has caught up', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);

    net.down.set(A, 'refused');
    await vault.save(login('While A was down'));
    expect(vault.snapshot().activeUrl).toBe(B);
    await settle(b);

    net.down.delete(A);
    await settle(a, b);
    await vault.sync();
    expect(vault.snapshot().activeUrl).toBe(B); // not looked yet: at most once a minute

    net.clock.now += 61_000;
    await vault.sync();
    expect(vault.snapshot().activeUrl).toBe(A);
    expect(names(vault)).toEqual(['While A was down']);
    await vault.save(login('Back home'));
    expect(a.store.liveItemCount(a.store.userByEmail(EMAIL)?.id as string)).toBe(2);
  });

  test('when all nodes are down it reports the failure and keeps the session and the cache', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Cached'));
    await settle(a, b);
    net.down.set(A, 'refused');
    net.down.set(B, 'refused');
    await expect(vault.sync()).rejects.toThrow();
    expect(vault.snapshot().status).toBe('unlocked');
    expect(vault.snapshot().syncError).not.toBeNull();
    expect(names(vault)).toEqual(['Cached']);

    net.down.delete(B);
    await vault.sync();
    expect(vault.snapshot().activeUrl).toBe(B);
  });

  test('a node that does not know the session yet does not log the client out', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);

    // A session made on A, which fails before telling B.
    net.split = true;
    const phone = await client(net, 'phone');
    await phone.login(A, EMAIL, PASSWORD);
    await phone.save(login('Only on A'));
    net.split = false;
    net.down.set(A, 'refused');

    await expect(phone.sync()).rejects.toThrow();
    expect(phone.snapshot().status).toBe('unlocked');
    expect(names(phone)).toEqual(['Only on A']);

    net.down.delete(A);
    await phone.sync();
    expect(phone.snapshot().activeUrl).toBe(A);
    await settle(a, b);
    await vault.sync();
    expect(names(vault)).toEqual(['Only on A']);
  });

  test('a node that lost the session sends the client to one that has it', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    // As after restoring A from an old backup.
    a.store.db.query('DELETE FROM sessions').run();
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', activeUrl: B, syncError: null });
  });

  test('a 401 with the other node out of reach keeps the session: it may just be a lagging node', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Cached'));
    await settle(a, b);
    a.store.db.query('DELETE FROM sessions').run();
    net.down.set(B, 'refused');
    await expect(vault.sync()).rejects.toThrow();
    expect(vault.snapshot().status).toBe('unlocked');
    expect(names(vault)).toEqual(['Cached']);
    // A answered, so this is not a lost connection: the session is refused, and the client says so.
    expect(vault.snapshot().sessionRejected).toBe(true);
    net.down.delete(B);
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({ activeUrl: B, syncError: null, sessionRejected: false });
  });

  test('all nodes down is a lost connection, not a refused session', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    net.down.set(A, 'refused');
    net.down.set(B, 'proxy-error');
    await expect(vault.sync()).rejects.toThrow();
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', sessionRejected: false });
    expect(vault.snapshot().syncError).not.toBeNull();
  });

  test('a session every node refuses ends', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    const id = a.store.userByEmail(EMAIL)?.id as string;
    a.store.deleteOtherSessions(id, null);
    await settle(a, b);
    await expect(vault.sync()).rejects.toThrow();
    expect(vault.snapshot()).toMatchObject({ status: 'logged-out', sessionRejected: true });
  });

  test('a node removed from the cluster does not keep a refused session open', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const b = await addNode(net, B, [A]);
    await settle(a, b);
    const vault = await registered(net);
    await vault.save(login('Cached'));
    await settle(a, b);
    expect(vault.snapshot().nodes).toEqual([A, B]);

    // B is replaced by C: taken out of the cluster and switched off. This client does not come back before
    // its session expires, so it never hears: its list of nodes is renewed only by a sync, and a sync takes
    // a session.
    const c = await addNode(net, C, [A]);
    await settle(a, b, c);
    a.store.removeNode(B);
    await settle(a, c);
    net.down.set(B, 'refused');
    net.clock.now += 31 * 24 * 3600_000;
    const info = await (await net.fetchFor('client')(`${A}/api/info`)).json();
    expect(info).toMatchObject({ nodes: [A, C], removed: [B] });

    await expect(vault.sync()).rejects.toThrow();
    // Not “B is out of reach, so keep waiting”, for ever: A says B is gone, and C refuses the session too.
    expect(vault.snapshot()).toMatchObject({ status: 'logged-out', sessionRejected: true, email: EMAIL });
    expect(net.requests).toContain(`client ${C}/api/account`);
    await vault.login(A, EMAIL, PASSWORD);
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', nodes: [A, C], sessionRejected: false });
    expect(names(vault)).toEqual(['Cached']);
  });

  test('a removed home server does not keep a refused session open either', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    net.down.set(A, 'refused');
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({ serverUrl: A, activeUrl: B });

    b.store.removeNode(A);
    await b.cluster.sync();
    net.clock.now += 31 * 24 * 3600_000;
    await expect(vault.sync()).rejects.toThrow();
    expect(vault.snapshot()).toMatchObject({ status: 'logged-out', sessionRejected: true });
  });

  test('a node the answering one never heard of is still waited for', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Cached'));
    await settle(a, b);

    // A comes back from a backup older than the cluster: it knows neither the session nor B, and B is away.
    // B may hold what only it and this cache have, so nothing is thrown away, however often the client asks.
    const restored = await addNode(net, A);
    await restored.cluster.sync();
    net.down.set(B, 'refused');
    for (let i = 0; i < 2; i++) {
      await expect(vault.sync()).rejects.toThrow();
      expect(vault.snapshot()).toMatchObject({ status: 'unlocked', nodes: [A, B], sessionRejected: true });
      expect(names(vault)).toEqual(['Cached']);
    }

    net.down.delete(B);
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({ activeUrl: B, syncError: null, sessionRejected: false });
  });

  test('a node that joined since the last sync is asked before a refused session ends', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Cached'));
    await settle(a, b);
    const c = await addNode(net, C, [A]);
    await settle(a, b, c);
    expect(vault.snapshot().nodes).toEqual([A, B]);

    // As after restoring A from an old backup, while B is away: only C can vouch for the session.
    a.store.db.query('DELETE FROM sessions').run();
    net.down.set(B, 'refused');
    await vault.sync();
    expect(vault.snapshot()).toMatchObject({
      status: 'unlocked',
      activeUrl: C,
      nodes: [A, B, C],
      syncError: null,
      sessionRejected: false,
    });
    expect(names(vault)).toEqual(['Cached']);
  });

  test('a node that just started does not get to say who was removed', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Cached'));
    await settle(a, b);

    // A restarts believing B removed, and has not talked to anyone yet: B may have joined again since.
    const restarted = await addNode(net, A, [B]);
    restarted.store.db.transaction(() => {
      restarted.store.putNode({ id: 'old-b', url: B, version: 1, removed: 1 });
    })();
    expect(restarted.cluster.removed()).toEqual([B]);
    expect(restarted.cluster.synced()).toBe(false);
    net.down.set(B, 'refused');
    await expect(vault.sync()).rejects.toThrow();
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', sessionRejected: true });
    expect(names(vault)).toEqual(['Cached']);
  });

  test('a login reaches another node when the given one is down', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    await vault.logout();
    await settle(a, b);
    net.down.set(A, 'refused');
    await vault.login(A, EMAIL, PASSWORD);
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', activeUrl: B, serverUrl: A });
  });

  test('a login for another server never falls back to the old cluster', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    await vault.logout();
    const seen: string[] = [];
    const outsider = await Vault.open({
      storage: new MemoryStorage({
        v: 1,
        serverUrl: A,
        nodes: [A, B],
        email: EMAIL,
        session: null,
      }),
      device: { name: 'x', type: 'web' },
      defaultServerUrl: A,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new URL(new Request(input, init).url).origin);
        throw new TypeError('down');
      }) as unknown as typeof fetch,
    });
    await expect(outsider.login('https://other.test', EMAIL, PASSWORD)).rejects.toThrow();
    expect(new Set(seen)).toEqual(new Set(['https://other.test']));
  });

  test('tokens never go to a node without TLS', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    a.store.db.transaction(() => {
      a.store.putNode({ id: 'plain', url: 'http://plain.test', version: 1, removed: 0 });
    })();
    const vault = await registered(net);
    expect(vault.snapshot().nodes).toEqual([A]);
  });
});

describe('edits during a split', () => {
  async function splitWithItem() {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    const saved = await laptop.save(login('Shared', 'original'));
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);
    await settle(a, b);
    net.split = true;
    return { net, a, b, laptop, phone, saved };
  }

  test('neither of two concurrent edits is lost: the later wins, the other becomes a copy', async () => {
    const { net, a, b, laptop, phone, saved } = await splitWithItem();
    const item = saved.item as LoginItem;
    await laptop.save({ ...item, login: { ...item.login, password: 'from-laptop' } }, saved.id);
    net.clock.now += 1000;
    await phone.save({ ...item, login: { ...item.login, password: 'from-phone' } }, saved.id);
    net.split = false;
    await settle(a, b);

    expect(itemState(a.store)).toEqual(itemState(b.store));
    const id = a.store.userByEmail(EMAIL)?.id as string;
    expect(a.store.pendingConflicts(id)).toHaveLength(1);
    expect(b.store.pendingConflicts(id)).toHaveLength(1);

    await laptop.sync();
    const passwords = laptop
      .snapshot()
      .entries.map((e) => [
        e.item.name.startsWith('Shared (конфликт'),
        (e.item as { login: { password: string } }).login.password,
      ])
      .sort();
    expect(passwords).toEqual([
      [false, 'from-phone'],
      [true, 'from-laptop'],
    ]);

    // A second client does not make a second copy, and the conflict is done everywhere.
    await phone.sync();
    await settle(a, b);
    expect(a.store.pendingConflicts(id)).toHaveLength(0);
    expect(b.store.pendingConflicts(id)).toHaveLength(0);
    await phone.sync();
    expect(phone.snapshot().entries).toHaveLength(2);
    expect(itemState(a.store)).toEqual(itemState(b.store));
  });

  test('a locked client leaves the copy for later', async () => {
    const { net, a, b, laptop, phone, saved } = await splitWithItem();
    await laptop.save({ ...saved.item, name: 'L' }, saved.id);
    await phone.save({ ...saved.item, name: 'P' }, saved.id);
    net.split = false;
    await settle(a, b);
    const id = a.store.userByEmail(EMAIL)?.id as string;
    laptop.lock();
    await laptop.sync();
    expect(a.store.pendingConflicts(id)).toHaveLength(1);
    await laptop.unlock(PASSWORD);
    await laptop.sync();
    expect(a.store.pendingConflicts(id)).toHaveLength(0);
    expect(laptop.snapshot().entries).toHaveLength(2);
  });

  test('an edit concurrent with a delete survives as a copy, whichever is later', async () => {
    const { net, a, b, laptop, phone, saved } = await splitWithItem();
    await phone.save({ ...saved.item, name: 'Edited' }, saved.id);
    net.clock.now += 1000;
    await laptop.remove(saved.id);
    net.split = false;
    await settle(a, b);
    expect(itemState(a.store)).toEqual(itemState(b.store));
    await laptop.sync();
    expect(names(laptop).filter((n) => n.startsWith('Edited (конфликт'))).toHaveLength(1);
  });

  test('sequential edits across a healed split are no conflict', async () => {
    const { net, a, b, laptop, phone, saved } = await splitWithItem();
    const first = await phone.save({ ...saved.item, name: 'First' }, saved.id);
    await phone.save({ ...first.item, name: 'Second' }, saved.id);
    net.split = false;
    await settle(a, b);
    const id = a.store.userByEmail(EMAIL)?.id as string;
    expect(a.store.pendingConflicts(id)).toHaveLength(0);
    await laptop.sync();
    expect(names(laptop)).toEqual(['Second']);
  });

  test('a password change wins over a session opened meanwhile with the old password', async () => {
    const { net, a, b, laptop } = await splitWithItem();
    await laptop.changePassword(PASSWORD, 'a new master password');
    // An attacker with the old password reaches the node that has not heard yet.
    const attacker = await client(net, 'attacker', B);
    net.clock.now += 1000;
    await attacker.login(B, EMAIL, PASSWORD);
    net.split = false;
    await settle(a, b);

    await expect(attacker.sync()).rejects.toThrow();
    expect(attacker.snapshot().status).toBe('logged-out');
    await laptop.sync();
    expect(laptop.snapshot().status).toBe('unlocked');
    const relog = await client(net, 'relog', B);
    await relog.login(B, EMAIL, 'a new master password');
    expect(relog.snapshot().status).toBe('unlocked');
  });

  test('the session that changed the password survives on the other node', async () => {
    const { a, b, laptop, net } = await splitWithItem();
    net.split = false;
    await laptop.changePassword(PASSWORD, 'a new master password');
    await settle(a, b);
    net.down.set(A, 'refused');
    await laptop.sync();
    expect(laptop.snapshot()).toMatchObject({ status: 'unlocked', activeUrl: B });
  });

  test('a key rotation beats later edits under the old key: the vault stays readable', async () => {
    const { net, a, b, laptop, phone, saved } = await splitWithItem();
    // The other node is heard before the rotation, and the link fails right after it.
    net.split = false;
    await laptop.rotateUserKey(PASSWORD);
    net.split = true;
    net.clock.now += 1000;
    // Later by the clock, but under the key that no longer exists.
    await phone.save({ ...saved.item, name: 'Under the old key' }, saved.id);
    await phone.save(login('New under the old key'));
    net.split = false;
    await settle(a, b);

    expect(itemState(a.store)).toEqual(itemState(b.store));
    const reader = await client(net, 'reader', B);
    await reader.login(B, EMAIL, PASSWORD);
    expect(reader.snapshot().problems).toHaveLength(0);
    expect(names(reader)).toEqual(['Shared']);
    await laptop.sync();
    expect(laptop.snapshot()).toMatchObject({ status: 'unlocked', problems: [] });
    await expect(phone.sync()).rejects.toThrow();
    expect(phone.snapshot().status).toBe('logged-out');
  });

  test('a password change under the old key cannot strand the vault behind a key rotation', async () => {
    const { net, a, b, laptop, phone } = await splitWithItem();
    net.split = false;
    await laptop.rotateUserKey(PASSWORD);
    net.split = true;
    net.clock.now += 1000;
    await phone.changePassword(PASSWORD, 'password from the phone');
    // A session opened on the side that is about to lose.
    const late = await client(net, 'late', B);
    await late.login(B, EMAIL, 'password from the phone');
    net.split = false;
    await settle(a, b);

    expect(b.store.userByEmail(EMAIL)?.auth_hash).toBe(a.store.userByEmail(EMAIL)?.auth_hash as string);
    await expect(late.sync()).rejects.toThrow();
    const reader = await client(net, 'reader', B);
    await reader.login(B, EMAIL, PASSWORD);
    expect(reader.snapshot()).toMatchObject({ status: 'unlocked', problems: [] });
    expect(names(reader)).toEqual(['Shared']);
  });

  test('two accounts on one e-mail: the older keeps it, the other stays reachable by admins', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const b = await addNode(net, B, [A]);
    await settle(a, b);
    net.split = true;
    const first = await registered(net, 'first', A);
    await first.save(login('First account'));
    net.clock.now += 1000;
    const second = await registered(net, 'second', B);
    await second.save(login('Second account'));
    net.split = false;
    await settle(a, b);

    expect(a.store.userCount()).toBe(2);
    expect(
      a.store
        .listUsers()
        .map((u) => u.email)
        .sort(),
    ).toEqual(
      b.store
        .listUsers()
        .map((u) => u.email)
        .sort(),
    );
    const reader = await client(net, 'reader', B);
    await reader.login(B, EMAIL, PASSWORD);
    expect(names(reader)).toEqual(['First account']);
  });
});

describe('hard cases', () => {
  const snapshot = (node: Node) => node.store.db.serialize();

  /** The node as it was at `image`: same id, same address, everything since forgotten. */
  async function restore(net: Network, node: Node, image: Uint8Array): Promise<Node> {
    const store = new Store(Database.deserialize(image, { strict: true } as never), () => net.clock.now);
    store.db.run('PRAGMA foreign_keys = ON');
    const config = { secret: SECRET, url: node.url, peers: [] };
    const cluster = await ClusterNode.create({
      store,
      config,
      version: 'test',
      fetch: net.fetchFor('node'),
      now: () => net.clock.now,
      log: () => {},
    });
    net.apps.set(
      node.url,
      createApp({
        config: {
          host: '127.0.0.1',
          port: 0,
          dataDir: '/nonexistent',
          webDir: null,
          signup: 'open',
          trustProxy: false,
          publicUrl: node.url,
          production: false,
          cluster: config,
        },
        store,
        limiter: new RateLimiter(() => net.clock.now),
        serverKey: deriveClusterKey(SECRET, 'prelogin'),
        version: 'test',
        cluster,
        now: () => net.clock.now,
        log: () => {},
      }),
    );
    return { url: node.url, store, cluster };
  }

  test('an account deleted and registered again keeps its e-mail on a node that was behind', async () => {
    const { net, a, b } = await twoNodes();
    const first = await registered(net);
    await settle(a, b);
    net.split = true;
    await first.api().deleteAccount(await first.authKeyFor(PASSWORD));
    net.clock.now += 1000;
    const second = await registered(net);
    net.split = false;
    await settle(a, b);
    for (const node of [a, b]) expect(node.store.listUsers().map((u) => u.email)).toEqual([EMAIL]);
    const again = await client(net, 'x', B);
    await again.login(B, EMAIL, PASSWORD);
    expect(again.snapshot().account?.id).toBe(second.snapshot().account?.id as string);
  });

  test('a node restored from a backup loses nothing, and neither do peers and clients', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    await laptop.save(login('Old'));
    const phone = await client(net, 'phone');
    await phone.login(A, EMAIL, PASSWORD);
    await settle(a, b);
    const image = snapshot(a);

    // After the backup: a little that peers and clients have seen.
    await laptop.importItems(Array.from({ length: 3 }, (_, i) => login(`Lost in the restore ${i}`)));
    await settle(a, b);
    await phone.sync();
    expect(phone.snapshot().entries).toHaveLength(4);

    // After the restore: more writes than were forgotten, so numbering from where the backup stopped would
    // run past the cursors of the peer and the phone, and they would skip the first of these.
    net.clock.now += 60_000;
    net.split = true;
    const restored = await restore(net, a, image);
    await laptop.importItems(Array.from({ length: 20 }, (_, i) => login(`After the restore ${i}`)));

    await phone.sync();
    expect(names(phone).filter((n) => n.startsWith('After the restore'))).toHaveLength(20);

    net.split = false;
    await settle(restored, b);
    expect(itemState(b.store)).toEqual(itemState(restored.store));
    const userId = b.store.userByEmail(EMAIL)?.id as string;
    expect(b.store.liveItems(userId)).toHaveLength(24);
    await phone.sync();
    expect(phone.snapshot().entries).toHaveLength(24);
  });

  test('a rotation whose answer is lost locks the vault instead of writing under the old key', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('Keep'));
    await settle(a, b);

    net.loseAnswerTo = '/api/account/rotate-key';
    await expect(vault.rotateUserKey(PASSWORD)).rejects.toThrow();
    await settle(a, b);
    await vault.sync().catch(() => undefined);
    await vault.sync();

    expect(vault.snapshot().status).toBe('locked');
    await vault.unlock(PASSWORD);
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', problems: [] });
    expect(names(vault)).toEqual(['Keep']);
    await vault.save(login('New'));
    await settle(a, b);
    const reader = await client(net, 'reader');
    await reader.login(A, EMAIL, PASSWORD);
    expect(reader.snapshot().problems).toHaveLength(0);
    expect(names(reader).sort()).toEqual(['Keep', 'New']);
  });

  test('a password change whose answer is lost is not retried into “wrong password”', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await settle(a, b);
    net.loseAnswerTo = '/api/account/password';
    const err = await vault.changePassword(PASSWORD, 'the new password').catch((e) => e);
    expect(err.name).toBe('NetworkError');
    await settle(a, b);
    await vault.sync();
    expect(vault.snapshot().status).toBe('locked');
    await vault.unlock('the new password');
    expect(vault.snapshot().status).toBe('unlocked');
  });

  test('moving to a node that is behind gives it what the cache has, instead of forgetting', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    const edited = await vault.save(login('Edited on A only'));
    const deleted = await vault.save(login('Deleted on B'));
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);
    await settle(a, b);

    net.split = true;
    await phone.remove(deleted.id);
    await vault.save(login('Created on A only'));
    await vault.save({ ...edited.item, name: 'Newer on A only' }, edited.id);
    net.down.set(A, 'refused');
    await vault.sync();
    await vault.sync();

    expect(vault.snapshot().activeUrl).toBe(B);
    expect(names(vault).sort()).toEqual(['Created on A only', 'Newer on A only']);
    const id = b.store.userByEmail(EMAIL)?.id as string;
    expect(b.store.liveItems(id)).toHaveLength(2);

    // A is gone for good here; if it comes back, nothing breaks and nothing doubles either.
    net.down.delete(A);
    net.split = false;
    await settle(a, b);
    expect(itemState(a.store)).toEqual(itemState(b.store));
    expect(a.store.pendingConflicts(id)).toHaveLength(0);
  });

  test('a session the other node never heard of stays where it is when its node dies', async () => {
    const { net, a, b } = await twoNodes();
    const owner = await registered(net);
    await owner.save(login('Mine'));
    await settle(a, b);

    net.split = true;
    const fresh = await client(net, 'fresh');
    await fresh.login(A, EMAIL, PASSWORD);
    net.down.set(A, 'refused');
    await expect(fresh.sync()).rejects.toThrow();

    // B says 401, A cannot be asked: not a reason to wipe the only copy of the cache.
    expect(fresh.snapshot()).toMatchObject({ status: 'unlocked', syncError: expect.any(String) });
    expect(names(fresh)).toEqual(['Mine']);
    expect(fresh.snapshot().activeUrl).toBe(A);

    // A new login goes through the node that is left.
    await fresh.logout();
    await fresh.login(A, EMAIL, PASSWORD);
    expect(fresh.snapshot().activeUrl).toBe(B);
    expect(names(fresh)).toEqual(['Mine']);
  });

  test('a version from the cache does not silently beat a concurrent edit on the new node', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    const shared = await vault.save(login('Original'));
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);

    net.split = true;
    // The phone first, so the laptop's version is the later one by the clock.
    await phone.save({ ...shared.item, name: 'From the phone' }, shared.id);
    net.clock.now += 1000;
    await vault.save({ ...shared.item, name: 'From the laptop' }, shared.id);
    net.down.set(A, 'refused');
    await vault.sync();
    await vault.sync();
    await vault.sync();

    expect(vault.snapshot().activeUrl).toBe(B);
    const shown = names(vault);
    expect(shown).toHaveLength(2);
    expect(shown).toContain('From the laptop');
    expect(shown.find((n) => n !== 'From the laptop')).toStartWith('From the phone (конфликт');
  });

  test('a client cannot push a version from the future or from a key that does not exist', async () => {
    const { net, a } = await twoNodes();
    const vault = await registered(net);
    const saved = await vault.save(login('Mine'));
    const userId = a.store.userByEmail(EMAIL)?.id as string;
    const data = a.store.item(userId, saved.id)?.data as string;
    const head = a.store.head();
    const res = await vault.call((api) =>
      api.restoreItems({
        items: [
          { id: crypto.randomUUID(), revision: 2 ** 52, data, updatedAt: 'x', vv: {}, keyEpoch: 0 },
          { id: crypto.randomUUID(), revision: 1, data, updatedAt: 'x', vv: {}, keyEpoch: 7 },
        ],
      }),
    );
    expect(res.ok).toBe(true);
    expect(a.store.head()).toBe(head);
    expect(a.store.nextVersion()).toBeLessThan(2 ** 51);

    const bad = { id: crypto.randomUUID(), revision: 1, data, updatedAt: 'x', keyEpoch: 0 };
    const err = await vault
      .call((api) => api.restoreItems({ items: [{ ...bad, vv: { 'not a node': 1 } }] }))
      .catch((e) => e);
    expect(err.status).toBe(400);
  });

  test('a rotation reaches a peer in one piece, however far the sender gets', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    await laptop.importItems(Array.from({ length: 800 }, (_, i) => login(`Item ${i}`)));
    await settle(a, b);
    await laptop.rotateUserKey(PASSWORD);

    // B takes a single page, then A is gone.
    net.requests.length = 0;
    const realFetch = net.fetchFor('node');
    let pages = 0;
    const once = await ClusterNode.create({
      store: b.store,
      config: { secret: SECRET, url: B, peers: [] },
      version: 'test',
      now: () => net.clock.now,
      log: () => {},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (pages++ > 0) throw new TypeError('gone');
        return realFetch(input, init);
      }) as unknown as typeof fetch,
    });
    await once.sync();
    net.down.set(A, 'refused');

    const reader = await client(net, 'reader', B);
    await reader.login(B, EMAIL, PASSWORD);
    expect(reader.snapshot().problems).toHaveLength(0);
    expect(reader.snapshot().entries).toHaveLength(800);
  });

  test('a key rotation is refused while another node is out of reach', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('On both'));
    await settle(a, b);
    net.down.set(B, 'refused');
    const err = await vault.rotateUserKey(PASSWORD).catch((e) => e);
    expect(err.code).toBe('peer_unreachable');
    expect(vault.snapshot()).toMatchObject({ status: 'unlocked', problems: [] });
    net.down.delete(B);
    await vault.rotateUserKey(PASSWORD);
    expect(names(vault)).toEqual(['On both']);
  });

  test('a rotation first takes in what another node just received', async () => {
    const { net, a, b } = await twoNodes();
    const laptop = await registered(net);
    await settle(a, b);
    const phone = await client(net, 'phone', B);
    await phone.login(B, EMAIL, PASSWORD);
    await phone.save(login('Fresh on B'));
    // The server notices the vault changed under the client: nothing is lost, the client just tries again.
    expect((await laptop.rotateUserKey(PASSWORD).catch((e) => e)).code).toBe('conflict');
    await laptop.sync();
    expect(names(laptop)).toEqual(['Fresh on B']);
    await laptop.rotateUserKey(PASSWORD);
    expect(laptop.snapshot().problems).toHaveLength(0);
  });

  test('a peer named differently from what it announces is pulled once, under its real address', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    net.apps.set('https://internal.test', net.apps.get(A) as never);
    const vault = await registered(net);
    await vault.importItems(Array.from({ length: 700 }, (_, i) => login(`Item ${i}`)));

    const b = await addNode(net, B, ['https://internal.test']);
    await settle(a, b);
    expect(itemState(b.store)).toEqual(itemState(a.store));
    const viaAlias = net.requests.filter((r) =>
      r.startsWith('node https://internal.test/api/cluster/changes'),
    );
    expect(viaAlias).toHaveLength(1);
    expect(b.store.peerCursor(a.store.nodeId)).toBe(a.store.head());
    expect(b.cluster.synced()).toBe(true);
  });

  test('a sync in flight during a move does not leave the old node’s cursor', async () => {
    const { net, a, b } = await twoNodes();
    const vault = await registered(net);
    await vault.save(login('One'));
    await settle(a, b);

    let release: () => void = () => {};
    net.hold = { prefix: '/api/sync', release: new Promise((r) => (release = r)) };
    const inFlight = vault.sync();
    await Bun.sleep(10);
    net.hold = null;
    net.down.set(A, 'proxy-error');
    await vault.call((api) => api.sessions());
    expect(vault.snapshot().activeUrl).toBe(B);
    release();
    await inFlight;
    await vault.sync();

    const syncs = net.requests.filter((r) => r.startsWith(`client ${B}/api/sync`));
    expect(syncs[0]).toEndWith('since=0');
  });

  test('two nodes on a copied database say so, instead of pretending all is well', async () => {
    const net = new Network();
    const a = await addNode(net, A);
    const image = a.store.db.serialize();
    const twin = new Store(Database.deserialize(image, { strict: true } as never), () => net.clock.now);
    const cluster = await ClusterNode.create({
      store: twin,
      config: { secret: SECRET, url: B, peers: [A] },
      version: 'test',
      fetch: net.fetchFor('node'),
      now: () => net.clock.now,
      log: (e) => net.logs.push(e),
    });
    await cluster.sync();
    const down = net.logs.find((l) => l.event === 'cluster_peer_down');
    expect(String(down?.error)).toContain('its database was copied');
  });
});

describe('merging converges', () => {
  test('random writes on three nodes end identical, whatever got through when', async () => {
    let seed = 1234567;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const net = new Network();
    const nodes = [await addNode(net, A), await addNode(net, B, [A]), await addNode(net, C, [A])];
    await settle(...nodes);
    const a = nodes[0] as Node;
    const t = new Date(net.clock.now).toISOString();
    a.store.insertUser({
      id: 'user',
      email: EMAIL,
      authHash: 'h',
      kdf: FAST_KDF,
      salt: 's',
      protectedUserKey: 'k',
      now: t,
    });
    await settle(...nodes);

    const ids = Array.from({ length: 8 }, (_, i) => `item-${i}`);
    for (let step = 0; step < 400; step++) {
      net.clock.now += random(3);
      const node = nodes[random(3)] as Node;
      switch (random(5)) {
        case 0:
        case 1:
        case 2: {
          const id = ids[random(ids.length)] as string;
          node.store.writeItem('user', id, random(5) === 0 ? null : `v${step}`, t);
          break;
        }
        case 3:
          await node.cluster.sync();
          break;
        default:
          net.split = !net.split;
      }
    }
    net.split = false;
    await settle(...nodes);
    const conflicts = (n: Node) =>
      n.store.db.query('SELECT item_id, revision, data FROM item_conflicts ORDER BY 1, 2').all();
    for (const n of nodes) {
      expect(itemState(n.store)).toEqual(itemState(a.store));
      expect(conflicts(n)).toEqual(conflicts(a));
    }
    // Quiet again: one more round writes nothing.
    const heads = nodes.map((n) => n.store.head());
    await settle(...nodes);
    expect(nodes.map((n) => n.store.head())).toEqual(heads);
  });
});

describe('upgrading a single server', () => {
  test('existing data keeps working, and old cursors just fetch the vault again', async () => {
    // The schema of version 0.2.0, with a vault in it.
    const db = new Database(':memory:', { strict: true });
    db.run(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, auth_hash TEXT NOT NULL, kdf TEXT NOT NULL,
        salt TEXT NOT NULL, protected_user_key TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        vault_chars INTEGER NOT NULL DEFAULT 0, totp_secret TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0,
        totp_last_step INTEGER, recovery_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE, device_name TEXT NOT NULL, device_type TEXT NOT NULL, ip TEXT, user_agent TEXT,
        created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE INDEX sessions_user ON sessions(user_id);
      CREATE TABLE items (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
        revision INTEGER NOT NULL, data TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, id));
      CREATE INDEX items_revision ON items(user_id, revision);
      CREATE TABLE invites (code_hash TEXT PRIMARY KEY, note TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        used_at TEXT, used_by TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, type TEXT NOT NULL, ip TEXT, detail TEXT,
        created_at TEXT NOT NULL);
      CREATE INDEX events_user ON events(user_id, id);
      PRAGMA user_version = 1;
      INSERT INTO users (id, email, auth_hash, kdf, salt, protected_user_key, revision, created_at, updated_at)
        VALUES ('u1', 'me@example.com', 'h', '{}', 's', 'k', 5, 't', 't');
      INSERT INTO items VALUES ('u1', 'i1', 2, 'one', 't', 't'), ('u1', 'i2', 4, 'two', 't', 't'), ('u1', 'i3', 5, NULL, 't', 't');
      INSERT INTO sessions (id, user_id, token_hash, device_name, device_type, created_at, last_used_at, expires_at)
        VALUES ('s1', 'u1', 'th', 'n', 'web', 't', 't', '2999');
    `);
    const { migrateForTest } = await import('../src/db.ts');
    migrateForTest(db);
    const store = new Store(db);

    // A client that had seen everything up to revision 4 gets all rows again, and the tombstone.
    const rows = store.itemsSince('u1', 4);
    expect(rows.map((r) => r.id).sort()).toEqual(['i1', 'i2', 'i3']);
    expect(store.vaultCursor('u1')).toBeGreaterThanOrEqual(Math.max(...rows.map((r) => r.seq)));
    expect(new Set(rows.map((r) => r.seq)).size).toBe(3);

    // Revisions stay, so optimistic locks of clients in flight stay valid; every feed position is unique.
    expect(store.item('u1', 'i1')?.revision).toBe(2);
    const seqs = db
      .query<{ seq: number }, []>(
        'SELECT seq FROM items UNION ALL SELECT seq FROM users UNION ALL SELECT seq FROM sessions',
      )
      .all()
      .map((r) => r.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(store.head()).toBeGreaterThanOrEqual(Math.max(...seqs));

    // New writes outrank the old numbers.
    const row = store.writeItem('u1', 'i1', 'one edited', 't');
    expect(row.revision).toBeGreaterThan(2);
    expect(row.seq).toBeGreaterThan(store.head() - 1);

    // A node that joins gets it all.
    const net = new Network();
    const old = await ClusterNode.create({
      store,
      config: { secret: SECRET, url: A, peers: [] },
      version: 't',
      log: () => {},
    });
    expect(old.nodes()).toEqual([A]);
    net.apps.set(A, {
      fetch: (req) => old.handle(req, new URL(req.url)),
    });
    const b = await addNode(net, B, [A]);
    await b.cluster.sync();
    expect(b.store.item('u1', 'i1')).toMatchObject({ data: 'one edited' });
    expect(b.store.item('u1', 'i2')).toMatchObject({ data: 'two', revision: 4 });
    expect(b.store.item('u1', 'i3')).toMatchObject({ data: null, revision: 5 });
    expect(b.store.sessionById('s1')?.token_hash).toBe('th');
  });
});
