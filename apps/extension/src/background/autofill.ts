/**
 * Filling logins into pages.
 *
 * Invariant: a login is sent only to frames whose own URL matches one of the login's URIs (by the login's
 * match rules). The page cannot ask for a login; filling starts from the user (popup, shortcut, context
 * menu, inline menu, which is an extension page).
 */
import {
  isLogin,
  type LoginItem,
  loginsForUrl,
  parseTotp,
  totpCode,
  uriMatchesUrl,
  type VaultEntry,
} from '@arx/core';
import type { FillPayload, TabMessage } from '../shared/messages.ts';
import { copyFromWorker } from './clipboard.ts';
import { getVault, markUsed, usage } from './state.ts';

export async function sendToFrame<T = unknown>(
  tabId: number,
  frameId: number,
  message: TabMessage,
): Promise<T | undefined> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message, { frameId })) as T;
  } catch {
    // No content script in that frame (restricted page, still loading).
    return undefined;
  }
}

function frameMatches(entry: VaultEntry<LoginItem>, url: string): boolean {
  return entry.item.login.uris.some((u) => uriMatchesUrl(u.uri, u.match, url));
}

/** Fills a login into every frame of the tab it belongs to. Returns how many frames took it. */
export async function fillEntry(tabId: number, entryId: string, onlyFrameId?: number): Promise<number> {
  const vault = await getVault();
  const entry = vault.getEntry(entryId);
  if (!entry || !isLogin(entry)) throw new Error('no such login');
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const targets = frames.filter(
    (f) => (onlyFrameId === undefined || f.frameId === onlyFrameId) && frameMatches(entry, f.url),
  );
  if (targets.length === 0) return 0;

  let totp: string | null = null;
  if (entry.item.login.totp) {
    try {
      totp = await totpCode(parseTotp(entry.item.login.totp));
    } catch {
      totp = null;
    }
  }
  const fill: FillPayload = {
    username: entry.item.login.username,
    password: entry.item.login.password,
    totp,
  };
  const results = await Promise.all(
    targets.map((f) =>
      sendToFrame<{ filled: boolean; totpFilled: boolean }>(tabId, f.frameId, { type: 'tab:fill', fill }),
    ),
  );
  const filled = results.filter((r) => r?.filled).length;
  if (filled > 0) {
    await markUsed(entryId);
    // Like other managers: the code is on the clipboard for the 2FA step that usually follows.
    if (totp && !results.some((r) => r?.totpFilled)) await copyFromWorker(totp, true);
  }
  return filled;
}

/** Logins for a page, most recently used first. */
export async function matchesForUrl(url: string): Promise<VaultEntry<LoginItem>[]> {
  const vault = await getVault();
  if (vault.status !== 'unlocked') return [];
  const used = await usage();
  return loginsForUrl(vault.snapshot().entries, url).sort(
    (a, b) => (used[b.id] ?? 0) - (used[a.id] ?? 0) || a.item.name.localeCompare(b.item.name),
  );
}

/** Keyboard shortcut / context menu: the most recently used match for the active tab. */
export async function autofillActiveTab(): Promise<'filled' | 'locked' | 'none'> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url) return 'none';
  const vault = await getVault();
  if (vault.status !== 'unlocked') return 'locked';
  const [first] = await matchesForUrl(tab.url);
  if (!first) return 'none';
  return (await fillEntry(tab.id, first.id)) > 0 ? 'filled' : 'none';
}
