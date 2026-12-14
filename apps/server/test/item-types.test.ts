/**
 * Item types across clients. A type lives only inside the encrypted item, so the server takes any; what
 * matters is what a client does with a type it knows (`server`) and with one it does not: a record written
 * by a newer client must stay out of the way and stay intact.
 */
import { describe, expect, test } from 'bun:test';
import {
  isServer,
  itemAad,
  linkedSshKey,
  MemoryStorage,
  newFolder,
  newLogin,
  newServer,
  newSshKey,
  SymmetricKey,
  serversUsingKey,
  Vault,
} from '@arx/core';
import { FAST_KDF, makeServer, makeVault, SERVER } from './harness.ts';

const EMAIL = 'me@example.com';
const PASSWORD = 'correct horse battery staple';

async function registered() {
  const server = makeServer();
  const vault = await makeVault(server, 'laptop');
  await vault.register(SERVER, EMAIL, PASSWORD, { kdf: FAST_KDF });
  return { server, vault };
}

/** Stores a document as a newer client would: encrypted with the account's key, whatever its shape. */
async function putRaw(vault: Vault, document: unknown, id: string = crypto.randomUUID()): Promise<string> {
  const account = vault.snapshot().account;
  if (!account) throw new Error('no account');
  const key = await SymmetricKey.import(vault.exportUserKey());
  const data = await key.encryptJson(document, itemAad(account.id, id));
  await vault.call((api) => api.putItem(id, { data, baseRevision: null }));
  return id;
}

const rows = (server: ReturnType<typeof makeServer>) =>
  server.store.db.query('SELECT id, data FROM items WHERE data IS NOT NULL ORDER BY id').all() as {
    id: string;
    data: string;
  }[];

describe('server items', () => {
  test('a server and its SSH key reach another device; the server stores no plaintext', async () => {
    const { server, vault } = await registered();
    const key = await vault.save(newSshKey({ name: 'Deploy key', ssh: { fingerprint: 'SHA256:abc' } }));
    const saved = await vault.save(
      newServer({
        name: 'web-1',
        server: {
          host: 'web-1.example.org',
          port: 2222,
          username: 'ops',
          password: 'sudo-P@ss',
          sshKeyId: key.id,
        },
      }),
    );
    // The type and the link to the key are inside the ciphertext, like everything else.
    const dump = JSON.stringify(server.store.db.query('SELECT data FROM items').all());
    for (const plain of ['web-1', 'example.org', 'ops', 'sudo-P@ss', key.id, 'server']) {
      expect(dump).not.toContain(plain);
    }

    const phone = await makeVault(server, 'phone');
    await phone.login(SERVER, EMAIL, PASSWORD);
    const { entries, problems } = phone.snapshot();
    expect(problems).toEqual([]);
    const got = entries.find(isServer);
    expect(got?.item.server).toEqual({
      host: 'web-1.example.org',
      port: 2222,
      username: 'ops',
      password: 'sudo-P@ss',
      sshKeyId: key.id,
    });
    expect(linkedSshKey(entries, got?.item.server.sshKeyId ?? null)).toMatchObject({
      state: 'ok',
      entry: { id: key.id },
    });
    expect(serversUsingKey(entries, key.id).map((e) => e.id)).toEqual([saved.id]);
  });

  test('trash, restore, key rotation and deleting the key leave the server item whole', async () => {
    const { server, vault } = await registered();
    const key = await vault.save(newSshKey({ name: 'key' }));
    const item = newServer({ name: 'db', server: { host: 'db', password: 'p', sshKeyId: key.id } });
    const saved = await vault.save(item);

    await vault.trash(saved.id);
    expect(serversUsingKey(vault.snapshot().entries, key.id)).toEqual([]);
    await vault.restore(saved.id);
    await vault.rotateUserKey(PASSWORD);

    // The link is only an id: the key can go, and the server says so instead of breaking.
    await vault.remove(key.id);
    const fresh = await makeVault(server);
    await fresh.login(SERVER, EMAIL, PASSWORD);
    const got = fresh.snapshot().entries.find(isServer);
    expect(got?.item).toMatchObject({
      name: 'db',
      trashedAt: null,
      server: { host: 'db', sshKeyId: key.id },
    });
    expect(linkedSshKey(fresh.snapshot().entries, key.id)).toEqual({ state: 'missing' });
  });

  test('an import keeps the links among its items under their new ids', async () => {
    const { vault } = await registered();
    const items = [
      newFolder('Прод'),
      newSshKey({ name: 'key', folderId: 'old-folder' }),
      newServer({ name: 'web', folderId: 'old-folder', server: { host: 'web', sshKeyId: 'old-key' } }),
    ];
    expect(await vault.importItems(items, undefined, ['old-folder', 'old-key', 'old-server'])).toBe(3);
    const { entries } = vault.snapshot();
    const folder = entries.find((e) => e.item.type === 'folder');
    const key = entries.find((e) => e.item.type === 'ssh');
    const web = entries.find(isServer);
    expect(web?.item.folderId).toBe(folder?.id ?? '');
    expect(web?.item.server.sshKeyId).toBe(key?.id ?? '');
    expect(key?.item).toMatchObject({ folderId: folder?.id });
    expect([folder?.id, key?.id, web?.id]).not.toContain('old-key');
  });
});

describe('a type written by a newer client', () => {
  const FUTURE = {
    type: 'from-the-future',
    name: 'Нечто новое',
    createdAt: '2030-01-01T00:00:00.000Z',
    updatedAt: '2030-01-01T00:00:00.000Z',
    payload: { secret: 'future-secret' },
  };

  test('does not break the sync, is not shown and stays as it was', async () => {
    const { server, vault } = await registered();
    const login = await vault.save(newLogin({ name: 'known', login: { password: 'p' } }));
    const futureId = await putRaw(vault, FUTURE);
    const stored = rows(server).find((r) => r.id === futureId)?.data;

    await vault.sync();
    expect(vault.snapshot().syncError).toBeNull();
    expect(vault.snapshot().entries.map((e) => e.id)).toEqual([login.id]);
    expect(vault.snapshot().problems.map((p) => p.id)).toEqual([futureId]);
    expect(vault.getEntry(futureId)).toBeUndefined();

    // Everything else goes on working around it.
    await vault.save({ ...login.item, name: 'renamed' }, login.id);
    await vault.trash(login.id);
    await vault.restore(login.id);
    // It cannot be trashed or restored by mistake: for this client there is no such entry.
    await vault.trash(futureId);
    await vault.restore(futureId);
    await vault.sync();
    expect(rows(server).find((r) => r.id === futureId)?.data).toBe(stored as string);
  });

  test('a fresh login, a lock and an unlock go the same way', async () => {
    const { server, vault } = await registered();
    await vault.save(newLogin({ name: 'known' }));
    const futureId = await putRaw(vault, FUTURE);
    const storage = new MemoryStorage();
    const phone = await Vault.open({
      storage,
      device: { name: 'phone', type: 'web' },
      defaultServerUrl: SERVER,
      fetch: server.fetch,
    });
    await phone.login(SERVER, EMAIL, PASSWORD);
    expect(phone.snapshot().entries.map((e) => e.item.name)).toEqual(['known']);
    phone.lock();
    await phone.unlock(PASSWORD);
    expect(phone.snapshot().entries.map((e) => e.item.name)).toEqual(['known']);
    expect(phone.snapshot().problems.map((p) => p.id)).toEqual([futureId]);
    // The ciphertext is kept in the cache untouched, for the client that will understand it.
    const cached = (await storage.load())?.session?.records[futureId]?.data;
    expect(cached).toBe(rows(server).find((r) => r.id === futureId)?.data as string);
  });

  test('the key is not rotated over it: the record would be lost', async () => {
    const { server, vault } = await registered();
    await vault.save(newLogin({ name: 'known' }));
    const futureId = await putRaw(vault, FUTURE);
    await vault.sync();
    const before = rows(server);
    await expect(vault.rotateUserKey(PASSWORD)).rejects.toThrow('rotation would lose them');
    expect(rows(server)).toEqual(before);
    // Still readable by whoever knows the type.
    const key = await SymmetricKey.import(vault.exportUserKey());
    const account = vault.snapshot().account;
    const data = before.find((r) => r.id === futureId)?.data as string;
    expect(await key.decryptJson(data, itemAad(account?.id ?? '', futureId))).toEqual(FUTURE);
  });
});
