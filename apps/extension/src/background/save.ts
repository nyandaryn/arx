/**
 * "Save this password?" after a login form is submitted.
 *
 * A content script reports the submitted credentials; the worker keeps them per tab (in session memory,
 * for up to five minutes, so the bar can still appear on the page the form navigated to and there is time
 * to unlock a locked vault) and asks the top frame to show the bar. Nothing is stored in the vault until
 * the user clicks in the bar or in the popup, both extension pages.
 *
 * Unlocking in the popup offers the save there at once: the login submitted while locked, or one typed into
 * the active tab's form and not submitted yet.
 */
import {
  baseDomain,
  displayHost,
  hostInSites,
  isLogin,
  loginsForSite,
  loginsForUrl,
  newLogin,
  parseWebUrl,
  siteHost,
  withPasswordChange,
} from '@arx/core';
import type { PendingSave, TypedLogin } from '../shared/messages.ts';
import { sendToFrame } from './autofill.ts';
import { getSettings, getVault, updateSettings } from './state.ts';

const PENDING_KEY = 'pendingSaves';
const USERNAME_KEY = 'lastUsernames';
const TTL_MS = 5 * 60_000;

interface Stored {
  url: string;
  username: string;
  password: string;
  at: number;
}

async function readMap<T>(key: string): Promise<Record<string, T>> {
  return ((await chrome.storage.session.get(key))[key] as Record<string, T> | undefined) ?? {};
}

async function writeMap<T>(key: string, map: Record<string, T>): Promise<void> {
  await chrome.storage.session.set({ [key]: map });
}

/** Never offer to save the master password: any node of the cluster is Arx's own login page. */
async function isArxServer(origin: string): Promise<boolean> {
  const { serverUrl, nodes } = (await getVault()).snapshot();
  return [serverUrl, ...nodes].some((url) => parseWebUrl(url)?.origin === origin);
}

/** First step of a two-step login (username page, then password page). */
export async function rememberUsername(tabId: number, url: string, username: string): Promise<void> {
  if (!username.trim()) return;
  const map = await readMap<{ username: string; url: string; at: number }>(USERNAME_KEY);
  map[tabId] = { username: username.trim(), url, at: Date.now() };
  await writeMap(USERNAME_KEY, map);
}

export async function onSubmitted(
  tabId: number,
  url: string,
  username: string,
  password: string,
): Promise<void> {
  const page = parseWebUrl(url);
  if (!page || !password) return;
  const settings = await getSettings();
  if (!settings.offerToSave) return;
  if (hostInSites(page.hostname, settings.neverSave)) return;
  const domain = baseDomain(page.hostname);
  // Never offer to save the Arx master password into Arx.
  if (await isArxServer(page.origin)) return;

  let user = username.trim();
  if (!user) {
    const remembered = (await readMap<{ username: string; url: string; at: number }>(USERNAME_KEY))[tabId];
    const rememberedUrl = remembered ? parseWebUrl(remembered.url) : null;
    if (
      remembered &&
      rememberedUrl &&
      baseDomain(rememberedUrl.hostname) === domain &&
      Date.now() - remembered.at < 5 * 60_000
    ) {
      user = remembered.username;
    }
  }

  // Nothing new when autofill already offers these exact credentials here, even from a sibling subdomain.
  const vault = await getVault();
  if (vault.status === 'unlocked') {
    const same = loginsForUrl(vault.snapshot().entries, url).find(
      (e) => e.item.login.username.toLowerCase() === user.toLowerCase(),
    );
    if (same && same.item.login.password === password) return;
  }

  const map = await readMap<Stored>(PENDING_KEY);
  map[tabId] = { url, username: user, password, at: Date.now() };
  await writeMap(PENDING_KEY, map);
  await sendToFrame(tabId, 0, { type: 'tab:save-bar', show: true });
}

/**
 * After an unlock in the popup: when nothing was submitted on the tab, a login typed into its form becomes
 * the pending save. The URL is the frame's own (from the browser), never the page's word; the top frame
 * goes first.
 */
export async function offerTyped(tabId: number): Promise<void> {
  if (await hasPending(tabId)) return;
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  frames.sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : 0));
  for (const frame of frames) {
    if (!parseWebUrl(frame.url)) continue;
    const typed = await sendToFrame<TypedLogin | null>(tabId, frame.frameId, { type: 'tab:collect-login' });
    if (!typed || typeof typed.password !== 'string' || !typed.password) continue;
    await onSubmitted(tabId, frame.url, String(typed.username ?? ''), typed.password);
    return;
  }
}

async function stored(tabId: number): Promise<Stored | null> {
  const map = await readMap<Stored>(PENDING_KEY);
  const s = map[tabId];
  if (!s) return null;
  if (Date.now() - s.at > TTL_MS) {
    delete map[tabId];
    await writeMap(PENDING_KEY, map);
    return null;
  }
  return s;
}

export async function hasPending(tabId: number): Promise<boolean> {
  return (await stored(tabId)) !== null;
}

/** What the bar shows: never the password itself. */
export async function pendingView(tabId: number): Promise<PendingSave | null> {
  const s = await stored(tabId);
  if (!s) return null;
  const vault = await getVault();
  const host = displayHost(s.url);
  if (vault.status !== 'unlocked')
    return { kind: 'add', host, url: s.url, username: s.username, locked: true };
  // Only a login of this very site is updated; a sibling subdomain's same username is another account.
  const match = loginsForSite(vault.snapshot().entries, s.url).find(
    (e) => e.item.login.username.toLowerCase() === s.username.toLowerCase(),
  );
  if (match) {
    return {
      kind: 'update',
      host,
      url: s.url,
      username: s.username,
      entryId: match.id,
      entryName: match.item.name,
      locked: false,
    };
  }
  return { kind: 'add', host, url: s.url, username: s.username, locked: false };
}

export async function clearPending(tabId: number): Promise<void> {
  const map = await readMap<Stored>(PENDING_KEY);
  delete map[tabId];
  await writeMap(PENDING_KEY, map);
  await sendToFrame(tabId, 0, { type: 'tab:save-bar', show: false });
}

export async function resolvePending(tabId: number, action: 'save' | 'never' | 'dismiss'): Promise<void> {
  const s = await stored(tabId);
  if (!s) return clearPending(tabId);
  if (action === 'never') {
    const page = parseWebUrl(s.url);
    if (page) {
      const settings = await getSettings();
      await updateSettings({ neverSave: [...new Set([...settings.neverSave, siteHost(page.hostname)])] });
    }
  }
  if (action === 'save') {
    const vault = await getVault();
    const view = await pendingView(tabId);
    if (!view || view.locked) throw new Error('vault is locked');
    if (view.kind === 'update' && view.entryId) {
      const entry = vault.getEntry(view.entryId);
      if (entry && isLogin(entry)) {
        const next = withPasswordChange(entry.item, {
          ...entry.item,
          login: { ...entry.item.login, password: s.password },
        });
        await vault.save(next, entry.id);
      }
    } else {
      const page = parseWebUrl(s.url);
      await vault.save(
        newLogin({
          name: displayHost(s.url),
          login: { username: s.username, password: s.password, uris: page ? [{ uri: page.origin }] : [] },
        }),
      );
    }
  }
  await clearPending(tabId);
}

export function forgetTab(tabId: number): void {
  void (async () => {
    for (const key of [PENDING_KEY, USERNAME_KEY]) {
      const map = await readMap<unknown>(key);
      if (tabId in map) {
        delete map[tabId];
        await writeMap(key, map);
      }
    }
  })();
}
