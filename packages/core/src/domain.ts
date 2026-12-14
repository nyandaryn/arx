/** URL matching between saved logins and pages, and relying-party checks for passkeys. */
import { getDomain, getPublicSuffix, parse } from 'tldts';

export type UriMatch = 'domain' | 'host' | 'startsWith' | 'exact' | 'never';

const TLD_OPTS = { allowPrivateDomains: true } as const;

/** Adds `https://` when the user typed a bare host such as `example.com/login`. */
export function normalizeUri(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  return `https://${text}`;
}

export function parseWebUrl(raw: string): URL | null {
  try {
    const url = new URL(normalizeUri(raw));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * The registrable domain (eTLD+1, private suffixes included, so `a.github.io` and `b.github.io` differ).
 * IP addresses, `localhost` and intranet names come back unchanged.
 */
export function baseDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return getDomain(host, TLD_OPTS) ?? host;
}

/**
 * A host as one site: lower case, no trailing dot, no leading `www.`. Sibling subdomains of one registrable
 * domain (`portal.example.dev`, `wiki.example.dev`) are separate sites with separate accounts.
 */
export function siteHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

/** Whether `hostname` is one of `sites` (compared as `siteHost`) or a subdomain of one. */
export function hostInSites(hostname: string, sites: readonly string[]): boolean {
  const host = siteHost(hostname);
  return sites.some((s) => {
    const site = siteHost(s);
    return host === site || host.endsWith(`.${site}`);
  });
}

/** Host without a leading `www.`, for display and default item names. */
export function displayHost(raw: string): string {
  const url = parseWebUrl(raw);
  if (!url) return raw.trim();
  return url.hostname.replace(/^www\./, '');
}

export function uriMatchesUrl(uri: string, match: UriMatch | undefined, pageUrl: string): boolean {
  const mode = match ?? 'domain';
  if (mode === 'never') return false;
  const saved = parseWebUrl(uri);
  const page = parseWebUrl(pageUrl);
  if (!saved || !page) return false;
  // Never offer a login saved for an https site on a plain-http page of the same domain.
  if (saved.protocol === 'https:' && page.protocol === 'http:' && page.hostname !== 'localhost') return false;
  switch (mode) {
    case 'domain':
      return baseDomain(saved.hostname) === baseDomain(page.hostname);
    case 'host':
      return saved.host === page.host;
    case 'startsWith':
      return page.href.startsWith(saved.href);
    case 'exact':
      return stripHash(page.href) === stripHash(saved.href);
  }
}

function stripHash(href: string): string {
  const i = href.indexOf('#');
  return i < 0 ? href : href.slice(0, i);
}

function isIpAddress(host: string): boolean {
  return parse(host).isIp === true || host.startsWith('[');
}

/**
 * WebAuthn §5.1.3/5.1.4: an RP ID must equal the origin's host or be a registrable-domain suffix of it,
 * and may not be a public suffix (`com`, `github.io`).
 */
export function isValidRpId(rpId: string, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const id = rpId.toLowerCase();
  if (!id || isIpAddress(host) || isIpAddress(id)) return false;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && host === 'localhost')) return false;
  if (host !== id && !host.endsWith(`.${id}`)) return false;
  if (host === 'localhost') return id === 'localhost';
  const suffix = getPublicSuffix(id, TLD_OPTS);
  return suffix !== id;
}
