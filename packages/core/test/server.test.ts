import { describe, expect, test } from 'bun:test';
import {
  exportChromeCsv,
  exportEncryptedJson,
  exportPlainJson,
  isLogin,
  isServer,
  isSshKey,
  linkedSshKey,
  loginsForUrl,
  matchesQuery,
  newFolder,
  newLogin,
  newServer,
  newSshKey,
  parseSshPort,
  readArxExport,
  readArxExportEntries,
  relinkItems,
  ServerItem,
  searchEntries,
  serverAddress,
  serverLabel,
  serversUsingKey,
  sshCommand,
  type VaultEntry,
  VaultItem,
  withPasswordChange,
} from '../src/index.ts';

const entry = <T extends VaultItem>(id: string, item: T): VaultEntry<T> => ({ id, revision: 1, item });

describe('schema', () => {
  test('a new server has the defaults another program relies on', () => {
    const item = newServer({ name: 'db-1' });
    expect(item).toMatchObject({
      type: 'server',
      name: 'db-1',
      notes: '',
      favorite: false,
      folderId: null,
      fields: [],
      trashedAt: null,
      server: { host: '', port: 22, username: '', password: '', sshKeyId: null },
      passwordHistory: [],
    });
    expect(item.createdAt).toBe(item.updatedAt);
    expect(VaultItem.parse(item)).toEqual(item);
  });

  test('the factory takes a part of `server` and the common fields', () => {
    const item = newServer({
      name: 'web',
      favorite: true,
      folderId: 'f1',
      fields: [{ name: 'root', value: 'root-pass', hidden: true }],
      server: { host: '10.0.0.5', port: 2222, username: 'ops', password: 'pw', sshKeyId: 'k1' },
    });
    expect(item.server).toEqual({
      host: '10.0.0.5',
      port: 2222,
      username: 'ops',
      password: 'pw',
      sshKeyId: 'k1',
    });
    expect(item.fields).toEqual([{ name: 'root', value: 'root-pass', hidden: true }]);
    expect(item).toMatchObject({ favorite: true, folderId: 'f1' });
  });

  test('is told apart from the other types by `type`', () => {
    const server = entry('s', newServer({ name: 's' }));
    expect(isServer(server)).toBe(true);
    expect(isLogin(server)).toBe(false);
    expect(isSshKey(server)).toBe(false);
    expect(isServer(entry('l', newLogin({ name: 'l' })))).toBe(false);
    expect(VaultItem.parse({ ...server.item }).type).toBe('server');
  });

  test('refuses a port that is not one, and a host longer than a host name', () => {
    const base = newServer({ name: 's' });
    for (const port of [0, 65536, 22.5, -1]) {
      expect(ServerItem.safeParse({ ...base, server: { ...base.server, port } }).success).toBe(false);
    }
    expect(ServerItem.safeParse({ ...base, server: { ...base.server, port: 65535 } }).success).toBe(true);
    expect(ServerItem.safeParse({ ...base, server: { ...base.server, host: 'h'.repeat(254) } }).success).toBe(
      false,
    );
  });

  test('fields of a newer client survive, in the item and in `server`', () => {
    const parsed = VaultItem.parse({
      ...newServer({ name: 's' }),
      later: 1,
      server: { host: 'h', jumpHost: 'bastion' },
    });
    expect(parsed).toMatchObject({ later: 1, server: { host: 'h', port: 22, jumpHost: 'bastion' } });
  });

  test('a type this client does not know is refused, not read as something else', () => {
    const future = { ...newServer({ name: 's' }), type: 'database' };
    expect(VaultItem.safeParse(future).success).toBe(false);
  });
});

describe('password history', () => {
  test('a changed server password goes to the history, newest first, ten at most', () => {
    let item = newServer({ name: 's', server: { password: 'p0' } });
    for (let i = 1; i <= 12; i++) {
      item = withPasswordChange(item, { ...item, server: { ...item.server, password: `p${i}` } });
    }
    expect(item.server.password).toBe('p12');
    expect(item.passwordHistory).toHaveLength(10);
    expect(item.passwordHistory.map((h) => h.password)).toEqual([
      'p11',
      'p10',
      'p9',
      'p8',
      'p7',
      'p6',
      'p5',
      'p4',
      'p3',
      'p2',
    ]);
    expect(Number.isNaN(Date.parse(item.passwordHistory[0]?.changedAt ?? ''))).toBe(false);
  });

  test('nothing is recorded for the same password, a first password or a new item', () => {
    const before = newServer({ name: 's', server: { password: 'same' } });
    const edited = { ...before, server: { ...before.server, host: 'other' } };
    expect(withPasswordChange(before, edited).passwordHistory).toEqual([]);
    const empty = newServer({ name: 's' });
    const first = { ...empty, server: { ...empty.server, password: 'first' } };
    expect(withPasswordChange(empty, first).passwordHistory).toEqual([]);
    expect(withPasswordChange(null, first).passwordHistory).toEqual([]);
  });

  test('logins keep working, and a login is not the history of a server', () => {
    const login = newLogin({ name: 'l', login: { password: 'old' } });
    const changed = withPasswordChange(login, { ...login, login: { ...login.login, password: 'new' } });
    expect(changed.passwordHistory.map((h) => h.password)).toEqual(['old']);
    const server = newServer({ name: 's', server: { password: 'new' } });
    expect(withPasswordChange(login, server).passwordHistory).toEqual([]);
  });
});

describe('search', () => {
  const server = entry(
    's',
    newServer({
      name: 'Продовый веб',
      notes: 'стойка 4',
      server: { host: 'web-1.Example.org', port: 2222, username: 'Deploy', password: 'hunter2-secret' },
    }),
  );

  test('finds a server by name, host and user name', () => {
    expect(matchesQuery(server, 'продов')).toBe(true);
    expect(matchesQuery(server, 'web-1.example')).toBe(true);
    expect(matchesQuery(server, 'deploy')).toBe(true);
    expect(matchesQuery(server, '')).toBe(true);
  });

  test('not by its password, and not when it is in the trash', () => {
    expect(matchesQuery(server, 'hunter2')).toBe(false);
    expect(matchesQuery(server, 'нет такого')).toBe(false);
    const trashed = entry('t', { ...server.item, trashedAt: new Date().toISOString() });
    expect(searchEntries([server, trashed], 'web-1').map((e) => e.id)).toEqual(['s']);
  });

  test('a server is never a login for a web page, whatever its host', () => {
    const sameHost = entry('s2', newServer({ name: 'site', server: { host: 'example.org', password: 'p' } }));
    const login = entry('l', newLogin({ name: 'site', login: { uris: [{ uri: 'https://example.org' }] } }));
    expect(loginsForUrl([sameHost, login], 'https://example.org/login').map((e) => e.id)).toEqual(['l']);
  });
});

describe('address and command', () => {
  test('the port shows only when it is not 22', () => {
    expect(serverAddress({ host: 'h.example', port: 22 })).toBe('h.example');
    expect(serverAddress({ host: 'h.example', port: 2222 })).toBe('h.example:2222');
    expect(serverAddress({ host: '2001:db8::1', port: 22 })).toBe('2001:db8::1');
    expect(serverAddress({ host: '2001:db8::1', port: 2222 })).toBe('[2001:db8::1]:2222');
    expect(serverAddress({ host: '', port: 2222 })).toBe('');
  });

  test('the list line is user@host', () => {
    expect(serverLabel({ host: 'h', port: 22, username: 'root' })).toBe('root@h');
    expect(serverLabel({ host: 'h', port: 2200, username: 'root' })).toBe('root@h:2200');
    expect(serverLabel({ host: 'h', port: 22, username: '' })).toBe('h');
    expect(serverLabel({ host: '', port: 22, username: 'root' })).toBe('root');
    expect(serverLabel({ host: '', port: 22, username: '' })).toBe('');
  });

  test('the ssh command', () => {
    expect(sshCommand({ host: 'h.example', port: 22, username: 'ops' })).toBe('ssh ops@h.example');
    expect(sshCommand({ host: 'h.example', port: 2222, username: 'ops' })).toBe('ssh -p 2222 ops@h.example');
    expect(sshCommand({ host: '10.0.0.5', port: 22, username: '' })).toBe('ssh 10.0.0.5');
    expect(sshCommand({ host: '[2001:db8::1]', port: 22, username: 'ops' })).toBe('ssh ops@2001:db8::1');
    expect(sshCommand({ host: '', port: 22, username: 'ops' })).toBe('');
  });

  test('a pasted command stays one argument and is not read as an option', () => {
    expect(sshCommand({ host: 'h; rm -rf ~', port: 22, username: 'ops' })).toBe("ssh 'ops@h; rm -rf ~'");
    expect(sshCommand({ host: "h'$(id)", port: 22, username: '' })).toBe("ssh 'h'\\''$(id)'");
    expect(sshCommand({ host: '-oProxyCommand=id', port: 22, username: '' })).toBe(
      "ssh -- '-oProxyCommand=id'",
    );
  });

  test('a port typed by hand', () => {
    expect(parseSshPort('')).toBe(22);
    expect(parseSshPort(' 2222 ')).toBe(2222);
    expect(parseSshPort('65535')).toBe(65535);
    for (const bad of ['0', '65536', '22a', '-1', '2.5', '1e3']) expect(parseSshPort(bad)).toBeNull();
  });
});

describe('the link to an SSH key', () => {
  const key = entry('k1', newSshKey({ name: 'Ключ деплоя', ssh: { fingerprint: 'SHA256:abc' } }));
  const trashedKey = entry('k2', newSshKey({ name: 'Старый', trashedAt: new Date().toISOString() }));
  const a = entry('a', newServer({ name: 'a', server: { host: 'a', sshKeyId: 'k1' } }));
  const b = entry('b', newServer({ name: 'b', server: { host: 'b', sshKeyId: 'k1' } }));
  const c = entry('c', newServer({ name: 'c', server: { host: 'c', sshKeyId: 'k2' } }));
  const gone = entry('d', newServer({ name: 'd', server: { host: 'd', sshKeyId: 'k1' }, trashedAt: 'x' }));
  const note = entry('n', newLogin({ name: 'k1' }));
  const all = [key, trashedKey, a, b, c, gone, note];

  test('a key knows the live servers that use it', () => {
    expect(serversUsingKey(all, 'k1').map((e) => e.id)).toEqual(['a', 'b']);
    expect(serversUsingKey(all, 'k2').map((e) => e.id)).toEqual(['c']);
    expect(serversUsingKey(all, 'nobody')).toEqual([]);
  });

  test('a server finds its key, or says plainly that it is in the trash or gone', () => {
    expect(linkedSshKey(all, null)).toEqual({ state: 'none' });
    expect(linkedSshKey(all, 'k1')).toEqual({ state: 'ok', entry: key });
    expect(linkedSshKey(all, 'k2')).toEqual({ state: 'trashed', entry: trashedKey });
    expect(linkedSshKey(all, 'deleted')).toEqual({ state: 'missing' });
    // An id that now belongs to something else is not a key either.
    expect(linkedSshKey(all, 'n')).toEqual({ state: 'missing' });
  });
});

describe('export and import', () => {
  const folder = entry('folder-old', newFolder('Прод'));
  const key = entry('key-old', newSshKey({ name: 'Ключ', folderId: 'folder-old' }));
  const server = entry(
    'server-old',
    newServer({
      name: 'web',
      folderId: 'folder-old',
      server: { host: 'h', port: 2222, username: 'ops', password: 'server-pass', sshKeyId: 'key-old' },
    }),
  );
  const stray = entry('stray-old', newServer({ name: 'stray', server: { sshKeyId: 'not-in-the-file' } }));
  const entries = [folder, key, server, stray];

  test('a server survives the plain and the encrypted Arx export', async () => {
    expect(await readArxExport(exportPlainJson(entries))).toEqual(entries.map((e) => e.item));
    const encrypted = await exportEncryptedJson(entries, 'backup-pass');
    expect(encrypted).not.toContain('server-pass');
    expect(await readArxExportEntries(encrypted, 'backup-pass')).toEqual(
      entries.map((e) => ({ id: e.id, item: e.item })),
    );
  });

  test('links follow the items to their new ids', () => {
    const items = entries.map((e) => e.item);
    const oldIds = entries.map((e) => e.id);
    const [, newKey, newServerItem, newStray] = relinkItems(items, oldIds, ['F', 'K', 'S', 'X']);
    expect(newKey).toMatchObject({ type: 'ssh', folderId: 'F' });
    expect(newServerItem).toMatchObject({ type: 'server', folderId: 'F', server: { sshKeyId: 'K' } });
    // A link out of the file is not this import's to change.
    expect(newStray).toMatchObject({ server: { sshKeyId: 'not-in-the-file' } });
    expect(items[2]).toEqual(server.item);
  });

  test("Chrome's CSV has logins only: no server password leaves in it", () => {
    const login = entry('l', newLogin({ name: 'site', login: { username: 'u', password: 'login-pass' } }));
    const csv = exportChromeCsv([...entries, login]);
    expect(csv).toContain('login-pass');
    expect(csv).not.toContain('server-pass');
    expect(csv.trim().split('\r\n')).toHaveLength(2);
  });
});
