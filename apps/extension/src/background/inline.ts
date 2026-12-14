/**
 * Which frame an inline menu belongs to.
 *
 * The menu is a web-accessible page, so any site could frame a copy of it. The content script that
 * really opens a menu first registers a random nonce here (over runtime messaging, which the page cannot
 * see) and passes it to the menu in its URL; the menu acts only through that nonce, and only within the
 * tab it was registered in. Extension frames are invisible to webNavigation, so the worker could not
 * find the menu's parent frame otherwise.
 */

interface Host {
  tabId: number;
  frameId: number;
  at: number;
}

const TTL_MS = 30 * 60_000;
const hosts = new Map<string, Host>();

export function registerInline(nonce: string, tabId: number, frameId: number): void {
  if (!/^[0-9a-f-]{36}$/.test(nonce)) return;
  const now = Date.now();
  for (const [key, h] of hosts) {
    // One live menu per frame; drop stale ones.
    if ((h.tabId === tabId && h.frameId === frameId) || now - h.at > TTL_MS) hosts.delete(key);
  }
  hosts.set(nonce, { tabId, frameId, at: now });
}

export function inlineHost(nonce: unknown, tabId: number | undefined): Host {
  const host = typeof nonce === 'string' ? hosts.get(nonce) : undefined;
  if (!host || host.tabId !== tabId || Date.now() - host.at > TTL_MS) throw new Error('unknown inline menu');
  return host;
}

export function forgetInlineTab(tabId: number): void {
  for (const [key, h] of hosts) if (h.tabId === tabId) hosts.delete(key);
}
