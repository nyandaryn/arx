/**
 * Requests from extension pages.
 *
 * Two levels of trust, decided by the sender's URL (an extension page's URL cannot be forged by a site):
 * - `trusted`: popup.html and prompt.html, which no website can load or frame. They get the whole vault.
 * - `framed`: notification.html and inline-menu.html are web-accessible, so any site could frame them.
 *   They act only on the tab (and, for the inline menu, the frame) they are in, and never read secrets.
 */
import { ApiClient, isLogin, type VaultItem } from '@arx/core';
import { localVaultService } from '@arx/ui/service';
import type {
  ExtensionSettings,
  InlineState,
  PasskeyDecision,
  RpcRequest,
  RpcResult,
} from '../shared/messages.ts';
import { serializeError } from '../shared/messages.ts';
import { fillEntry, matchesForUrl, sendToFrame } from './autofill.ts';
import { scheduleClear } from './clipboard.ts';
import { inlineHost } from './inline.ts';
import { promptInfo, resolvePrompt } from './passkeys.ts';
import { offerTyped, pendingView, resolvePending } from './save.ts';
import { getSettings, getVault, updateSettings } from './state.ts';

type Sender = chrome.runtime.MessageSender;
type Handler = (sender: Sender, ...args: never[]) => Promise<unknown> | unknown;

const TRUSTED_PAGES = new Set(['/popup.html', '/prompt.html']);
const FRAMED_PAGES = new Set(['/notification.html', '/inline-menu.html']);

export function pageOf(sender: Sender): 'trusted' | 'framed' | null {
  if (sender.id !== chrome.runtime.id || !sender.url) return null;
  let url: URL;
  try {
    url = new URL(sender.url);
  } catch {
    return null;
  }
  if (url.origin !== new URL(chrome.runtime.getURL('/')).origin) return null;
  if (TRUSTED_PAGES.has(url.pathname)) return 'trusted';
  if (FRAMED_PAGES.has(url.pathname)) return 'framed';
  return null;
}

async function service() {
  return localVaultService(await getVault());
}

const trusted: Record<string, Handler> = {
  ping: () => true,

  // VaultService
  serverInfo: (_s, url: string) => new ApiClient(url, null).info(),
  setServerUrl: async (_s, url: string) => (await service()).setServerUrl(url),
  login: async (
    _s,
    url: string,
    email: string,
    password: string,
    opts?: { totp?: string; recoveryCode?: string },
  ) => (await service()).login(url, email, password, opts),
  register: async (_s, url: string, email: string, password: string, opts?: { invite?: string }) =>
    (await service()).register(url, email, password, opts),
  unlock: async (_s, password: string) => (await service()).unlock(password),
  lock: async () => (await service()).lock(),
  logout: async () => (await service()).logout(),
  sync: async () => (await service()).sync(),
  save: async (_s, item: VaultItem, id?: string) => (await service()).save(item, id),
  remove: async (_s, id: string) => (await service()).remove(id),
  trash: async (_s, id: string) => (await service()).trash(id),
  restore: async (_s, id: string) => (await service()).restore(id),
  importItems: async (_s, items: VaultItem[], sourceIds?: string[]) =>
    (await service()).importItems(items, sourceIds ?? undefined),
  verifyPassword: async (_s, password: string) => (await service()).verifyPassword(password),
  changePassword: async (_s, current: string, next: string) =>
    (await service()).changePassword(current, next),
  rotateKey: async (_s, password: string) => (await service()).rotateKey(password),
  sessions: async () => (await service()).sessions(),
  revokeSession: async (_s, id: string) => (await service()).revokeSession(id),
  twoFactorSetup: async (_s, password: string) => (await service()).twoFactorSetup(password),
  twoFactorEnable: async (_s, code: string) => (await service()).twoFactorEnable(code),
  twoFactorDisable: async (_s, password: string, code: string) =>
    (await service()).twoFactorDisable(password, code),
  deleteAccount: async (_s, password: string) => (await service()).deleteAccount(password),

  // Popup
  tabMatches: async (_s, url: string) => (await matchesForUrl(url)).map((e) => e.id),
  fill: (_s, tabId: number, entryId: string) => fillEntry(tabId, entryId),
  clipboardCopied: () => scheduleClear(),
  getSettings: () => getSettings(),
  updateSettings: (_s, patch: Partial<ExtensionSettings>) => updateSettings(patch),
  tabPending: (_s, tabId: number) => pendingView(tabId),
  tabResolvePending: (_s, tabId: number, action: 'save' | 'never' | 'dismiss') =>
    resolvePending(tabId, action),
  tabOfferTyped: (_s, tabId: number) => offerTyped(tabId),

  // Passkey prompt
  passkeyInfo: (_s, id: string) => promptInfo(id),
  passkeyResolve: (_s, id: string, decision: PasskeyDecision) => resolvePrompt(id, decision),
};

function tabOf(sender: Sender): number {
  const id = sender.tab?.id;
  if (id === undefined || id < 0) throw new Error('not in a tab');
  return id;
}

/** The frame the inline menu was opened for, by the nonce its content script registered. */
async function hostFrame(
  sender: Sender,
  nonce: unknown,
): Promise<{ tabId: number; frameId: number; url: string }> {
  const { tabId, frameId } = inlineHost(nonce, tabOf(sender));
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
  if (!frame) throw new Error('the frame is gone');
  return { tabId, frameId, url: frame.url };
}

async function openPopup(): Promise<void> {
  try {
    await chrome.action.openPopup();
  } catch {
    // No focused browser window, or the popup is already open.
  }
}

const framed: Record<string, Handler> = {
  ping: () => true,
  openPopup: () => openPopup(),

  // Save bar (top frame of the tab)
  barView: (s) => pendingView(tabOf(s)),
  barResolve: (s, action: 'save' | 'never' | 'dismiss') => resolvePending(tabOf(s), action),
  barHeight: async (s, height: number) => {
    if (typeof height !== 'number' || !Number.isFinite(height)) throw new Error('bad height');
    await sendToFrame(tabOf(s), 0, { type: 'tab:save-bar-height', height });
  },

  // Inline menu
  inlineState: async (s, nonce: string): Promise<InlineState> => {
    const { url } = await hostFrame(s, nonce);
    const vault = await getVault();
    if (vault.status !== 'unlocked') return { status: vault.status, entries: [] };
    const entries = (await matchesForUrl(url)).filter(isLogin).map((e) => ({
      id: e.id,
      name: e.item.name,
      username: e.item.login.username,
    }));
    return { status: 'unlocked', entries };
  },
  inlineFill: async (s, nonce: string, entryId: string) => {
    const { tabId, frameId } = await hostFrame(s, nonce);
    await fillEntry(tabId, entryId, frameId);
    await sendToFrame(tabId, frameId, { type: 'tab:inline-close' });
  },
  inlineClose: async (s, nonce: string) => {
    const { tabId, frameId } = await hostFrame(s, nonce);
    await sendToFrame(tabId, frameId, { type: 'tab:inline-close' });
  },
};

export async function handleRpc(request: RpcRequest, sender: Sender): Promise<RpcResult> {
  const level = pageOf(sender);
  const table = level === 'trusted' ? trusted : level === 'framed' ? framed : null;
  const handler = table && Object.hasOwn(table, request.method) ? table[request.method] : undefined;
  if (!handler) return { ok: false, error: { name: 'Error', message: `no such method: ${request.method}` } };
  try {
    const args = Array.isArray(request.args) ? request.args : [];
    const value = await (handler as (sender: Sender, ...a: unknown[]) => unknown)(sender, ...args);
    return { ok: true, value: value ?? null };
  } catch (e) {
    return { ok: false, error: serializeError(e) };
  }
}
