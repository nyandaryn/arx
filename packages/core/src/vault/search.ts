/** Queries over decrypted entries shared by the web vault and the extension. */
import { displayHost, parseWebUrl, siteHost, uriMatchesUrl } from '../domain.ts';
import { isLogin, type LoginItem, type Passkey, type VaultEntry } from './items.ts';

const live = (e: VaultEntry) => e.item.type !== 'folder' && !e.item.trashedAt;

/**
 * Whether an entry matches a free-text query (name, username, site; note text; SSH public key, fingerprint;
 * a server's host and user name).
 */
export function matchesQuery(entry: VaultEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (entry.item.name.toLowerCase().includes(q)) return true;
  if (entry.item.type === 'note') return entry.item.notes.toLowerCase().includes(q);
  if (entry.item.type === 'ssh') {
    const { publicKey, fingerprint } = entry.item.ssh;
    return publicKey.toLowerCase().includes(q) || fingerprint.toLowerCase().includes(q);
  }
  if (entry.item.type === 'server') {
    const { host, username } = entry.item.server;
    return host.toLowerCase().includes(q) || username.toLowerCase().includes(q);
  }
  if (!isLogin(entry)) return false;
  const { username, uris } = entry.item.login;
  return username.toLowerCase().includes(q) || uris.some((u) => displayHost(u.uri).toLowerCase().includes(q));
}

/** Live (not trashed) items matching the query. */
export function searchEntries(entries: readonly VaultEntry[], query: string): VaultEntry[] {
  return entries.filter((e) => live(e) && matchesQuery(e, query));
}

/** Live logins with a URI matching the page, by their own match rules. */
export function loginsForUrl(entries: readonly VaultEntry[], pageUrl: string): VaultEntry<LoginItem>[] {
  return entries.filter(
    (e): e is VaultEntry<LoginItem> =>
      isLogin(e) &&
      !e.item.trashedAt &&
      e.item.login.uris.some((u) => uriMatchesUrl(u.uri, u.match, pageUrl)),
  );
}

/**
 * Logins whose password the save bar may update on a page: those autofill offers there (`loginsForUrl`)
 * through a URI saved for the page's own host (`www.` aside). Autofill's default domain rule lets a sibling
 * subdomain's login fill in, but a password typed on `billing.example.dev` belongs to that site and must
 * never overwrite the one saved for `tasks.example.dev`.
 */
export function loginsForSite(entries: readonly VaultEntry[], pageUrl: string): VaultEntry<LoginItem>[] {
  const page = parseWebUrl(pageUrl);
  if (!page) return [];
  const host = siteHost(page.hostname);
  return entries.filter(
    (e): e is VaultEntry<LoginItem> =>
      isLogin(e) &&
      !e.item.trashedAt &&
      e.item.login.uris.some((u) => {
        const saved = parseWebUrl(u.uri);
        return !!saved && siteHost(saved.hostname) === host && uriMatchesUrl(u.uri, u.match, pageUrl);
      }),
  );
}

export interface PasskeyRef {
  entryId: string;
  itemName: string;
  passkey: Passkey;
}

export function allPasskeys(entries: readonly VaultEntry[]): PasskeyRef[] {
  const out: PasskeyRef[] = [];
  for (const e of entries) {
    if (!isLogin(e) || e.item.trashedAt) continue;
    for (const passkey of e.item.login.passkeys) out.push({ entryId: e.id, itemName: e.item.name, passkey });
  }
  return out;
}

export function passkeysForRp(entries: readonly VaultEntry[], rpId: string): PasskeyRef[] {
  return allPasskeys(entries).filter((p) => p.passkey.rpId === rpId);
}

/**
 * Logins a passkey created on `origin` for `rpId` may join: those saved for the page's own host or for the
 * RP ID itself (`www.` aside). Autofill's default domain rule is too broad here: sibling subdomains
 * (`portal.example.dev`, `wiki.example.dev`) are separate sites with separate accounts, and a passkey belongs
 * to exactly one of them. Any other login can still be picked by searching.
 */
export function passkeyHomeCandidates(
  entries: readonly VaultEntry[],
  origin: string,
  rpId: string,
): VaultEntry<LoginItem>[] {
  const hosts = new Set([siteHost(rpId)]);
  const page = parseWebUrl(origin);
  if (page) hosts.add(siteHost(page.hostname));
  return entries.filter(
    (e): e is VaultEntry<LoginItem> =>
      isLogin(e) &&
      !e.item.trashedAt &&
      e.item.login.uris.some((u) => {
        if (u.match === 'never') return false;
        const saved = parseWebUrl(u.uri);
        return !!saved && hosts.has(siteHost(saved.hostname));
      }),
  );
}

/**
 * The login a new passkey should join: one of the site's own logins (see `passkeyHomeCandidates`) whose
 * username equals the passkey's user name, or an empty one. `null` means a new item.
 */
export function findPasskeyHome(
  entries: readonly VaultEntry[],
  origin: string,
  rpId: string,
  userName: string,
): VaultEntry<LoginItem> | null {
  const candidates = passkeyHomeCandidates(entries, origin, rpId);
  const name = userName.trim().toLowerCase();
  return (
    candidates.find((e) => e.item.login.username.trim().toLowerCase() === name && name !== '') ??
    candidates.find((e) => e.item.login.username === '' && e.item.login.passkeys.length === 0) ??
    null
  );
}

export function entriesWithTotp(entries: readonly VaultEntry[]): VaultEntry<LoginItem>[] {
  return entries.filter(
    (e): e is VaultEntry<LoginItem> => isLogin(e) && !e.item.trashedAt && !!e.item.login.totp,
  );
}
