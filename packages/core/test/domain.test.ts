import { describe, expect, test } from 'bun:test';
import {
  baseDomain,
  findPasskeyHome,
  hostInSites,
  isValidRpId,
  loginsForSite,
  loginsForUrl,
  newLogin,
  passkeyHomeCandidates,
  type UriMatch,
  uriMatchesUrl,
  type VaultEntry,
} from '../src/index.ts';

describe('uri matching', () => {
  test('domain mode matches subdomains of the registrable domain', () => {
    expect(uriMatchesUrl('https://example.com', 'domain', 'https://login.example.com/x')).toBe(true);
    expect(uriMatchesUrl('example.co.uk', undefined, 'https://www.example.co.uk/')).toBe(true);
    expect(uriMatchesUrl('https://example.com', 'domain', 'https://example.com.evil.net/')).toBe(false);
    expect(uriMatchesUrl('https://a.github.io', 'domain', 'https://b.github.io/')).toBe(false);
  });

  test('never downgrades https to http', () => {
    expect(uriMatchesUrl('https://example.com', 'domain', 'http://example.com/')).toBe(false);
    expect(uriMatchesUrl('http://example.com', 'domain', 'https://example.com/')).toBe(true);
  });

  test('host, startsWith, exact, never', () => {
    expect(uriMatchesUrl('https://a.example.com', 'host', 'https://b.example.com')).toBe(false);
    expect(uriMatchesUrl('https://a.example.com:8443', 'host', 'https://a.example.com:8443/x')).toBe(true);
    expect(uriMatchesUrl('https://x.com/app', 'startsWith', 'https://x.com/app/login')).toBe(true);
    expect(uriMatchesUrl('https://x.com/app', 'exact', 'https://x.com/app#frag')).toBe(true);
    expect(uriMatchesUrl('https://x.com', 'never', 'https://x.com')).toBe(false);
  });

  test('IPs and localhost compare as hosts', () => {
    expect(baseDomain('192.168.1.10')).toBe('192.168.1.10');
    expect(uriMatchesUrl('http://localhost:3000', 'domain', 'http://localhost:4000/')).toBe(true);
  });

  test('loginsForUrl skips trash', () => {
    const entries: VaultEntry[] = [
      {
        id: '1',
        revision: 1,
        item: newLogin({ name: 'a', login: { uris: [{ uri: 'https://example.com' }] } }),
      },
      {
        id: '2',
        revision: 1,
        item: newLogin({
          name: 'b',
          trashedAt: new Date().toISOString(),
          login: { uris: [{ uri: 'https://example.com' }] },
        }),
      },
    ];
    expect(loginsForUrl(entries, 'https://example.com/').map((e) => e.id)).toEqual(['1']);
  });
});

describe('passkey home', () => {
  const login = (id: string, uri: string, username: string, match?: UriMatch): VaultEntry => ({
    id,
    revision: 1,
    item: newLogin({ name: id, login: { username, uris: [{ uri, ...(match ? { match } : {}) }] } }),
  });
  const entries: VaultEntry[] = [
    login('portal', 'https://portal.example.dev/login', 'admin'),
    login('store', 'https://store.example.dev', 'admin'),
    login('wiki', 'https://wiki.example.dev', 'alice'),
    login('apex', 'https://www.example.dev', 'root'),
    login('muted', 'https://portal.example.dev', 'muted', 'never'),
  ];
  const ids = (list: VaultEntry[]) => list.map((e) => e.id);

  test('only the page host and the RP ID, not sibling subdomains', () => {
    // Autofill's domain rule would offer every *.example.dev login here.
    expect(ids(loginsForUrl(entries, 'https://portal.example.dev/'))).toEqual([
      'portal',
      'store',
      'wiki',
      'apex',
    ]);
    expect(ids(passkeyHomeCandidates(entries, 'https://portal.example.dev', 'portal.example.dev'))).toEqual([
      'portal',
    ]);
    // An RP ID of the parent domain adds logins saved for it (www. aside), still not the siblings.
    expect(ids(passkeyHomeCandidates(entries, 'https://portal.example.dev', 'example.dev'))).toEqual([
      'portal',
      'apex',
    ]);
  });

  test('suggests a login of the same site only', () => {
    // store has the same username, but it is another site.
    expect(findPasskeyHome(entries, 'https://portal.example.dev', 'portal.example.dev', 'admin')?.id).toBe(
      'portal',
    );
    expect(findPasskeyHome(entries, 'https://wiki.example.dev', 'wiki.example.dev', 'admin')).toBeNull();
    expect(findPasskeyHome(entries, 'https://shop.example.dev', 'shop.example.dev', 'admin')).toBeNull();
  });
});

describe('save bar site', () => {
  const login = (id: string, uri: string, match?: UriMatch): VaultEntry => ({
    id,
    revision: 1,
    item: newLogin({ name: id, login: { username: 'alice', uris: [{ uri, ...(match ? { match } : {}) }] } }),
  });
  const entries: VaultEntry[] = [
    login('tasks', 'https://tasks.example.org'),
    login('billing', 'https://billing.example.org/login'),
    login('apex', 'https://www.example.org'),
    login('muted', 'https://billing.example.org', 'never'),
    login('other-path', 'https://billing.example.org/admin', 'exact'),
  ];
  const ids = (list: VaultEntry[]) => list.map((e) => e.id);

  test('updates only a login of the page host, never a sibling subdomain', () => {
    // Autofill offers all of *.example.org; the update target is the page's own host only.
    expect(ids(loginsForUrl(entries, 'https://billing.example.org/'))).toEqual(['tasks', 'billing', 'apex']);
    expect(ids(loginsForSite(entries, 'https://billing.example.org/'))).toEqual(['billing']);
    expect(ids(loginsForSite(entries, 'https://notes.example.org/'))).toEqual([]);
    expect(ids(loginsForSite(entries, 'https://example.org/'))).toEqual(['apex']);
    // The login's own match rule and the https → http guard still apply.
    expect(ids(loginsForSite(entries, 'https://billing.example.org/admin'))).toEqual([
      'billing',
      'other-path',
    ]);
    expect(ids(loginsForSite(entries, 'http://billing.example.org/'))).toEqual([]);
  });

  test('never-save list: a host covers its subdomains, not its siblings', () => {
    expect(hostInSites('billing.example.org', ['billing.example.org'])).toBe(true);
    expect(hostInSites('www.billing.example.org', ['billing.example.org'])).toBe(true);
    expect(hostInSites('tasks.example.org', ['billing.example.org'])).toBe(false);
    expect(hostInSites('xbilling.example.org', ['billing.example.org'])).toBe(false);
    // Entries saved as registrable domains by older versions keep covering the whole domain.
    expect(hostInSites('tasks.example.org', ['example.org'])).toBe(true);
    expect(hostInSites('example.org', [])).toBe(false);
  });
});

describe('rp id', () => {
  test.each([
    ['example.com', 'https://example.com', true],
    ['example.com', 'https://login.example.com', true],
    ['login.example.com', 'https://example.com', false],
    ['com', 'https://example.com', false],
    ['github.io', 'https://me.github.io', false],
    ['me.github.io', 'https://me.github.io', true],
    ['example.com', 'http://example.com', false],
    ['localhost', 'http://localhost:8080', true],
    ['ample.com', 'https://example.com', false],
    ['127.0.0.1', 'https://127.0.0.1', false],
  ])('%s for %s → %s', (rpId, origin, ok) => {
    expect(isValidRpId(rpId, origin)).toBe(ok);
  });
});
