/**
 * Arx as a passkey provider.
 *
 * The MAIN-world shim forwards `navigator.credentials.create/get` to the content script, which forwards
 * them here. Every request opens a small prompt window (an extension page) where the user decides; the
 * page never learns anything before that decision. Requests Arx cannot or should not serve go back to the
 * browser's own implementation (`fallback`).
 *
 * Invariants:
 * - The origin is `sender.origin` of the top frame, never a value from the page; the RP ID is checked
 *   against it with the same rules a browser applies.
 * - A registration is answered only after the new passkey is saved on the server; if the save fails the
 *   site gets NotAllowedError, so it never holds a credential Arx lost.
 * - User verification (UV flag, unless the site discourages it): the vault was unlocked with the master
 *   password and the user confirms in the prompt. An unlocked vault is not asked for the password again,
 *   even when the site *requires* verification.
 */
import {
  type CreationOptionsJSON,
  canCreate,
  createCredential,
  findPasskeyHome,
  fromB64Url,
  getAssertion,
  isLogin,
  type LoginItem,
  newLogin,
  passkeyHomeCandidates,
  passkeysForRp,
  type RequestOptionsJSON,
  resolveRpId,
  selectCredentials,
  toB64Url,
  WebAuthnError,
} from '@arx/core';
import type {
  CreateOutcome,
  GetOutcome,
  PasskeyDecision,
  PasskeyPromptInfo,
  WebAuthnOutcome,
} from '../shared/messages.ts';
import { getSettings, getVault } from './state.ts';

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const MIN_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 10 * 60_000;

type Pending =
  | {
      kind: 'create';
      origin: string;
      rpId: string;
      tabId: number;
      documentId: string | undefined;
      requestId: string;
      options: CreationOptionsJSON;
      resolve: (outcome: CreateOutcome) => void;
      windowId: number | null;
      timer: ReturnType<typeof setTimeout>;
    }
  | {
      kind: 'get';
      origin: string;
      rpId: string;
      tabId: number;
      documentId: string | undefined;
      requestId: string;
      options: RequestOptionsJSON;
      resolve: (outcome: GetOutcome) => void;
      windowId: number | null;
      timer: ReturnType<typeof setTimeout>;
    };

const pending = new Map<string, Pending>();

const notAllowed = (message: string) => ({ kind: 'error', name: 'NotAllowedError', message }) as const;

function finish(id: string, outcome: WebAuthnOutcome<never> | CreateOutcome | GetOutcome): void {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  (p.resolve as (o: typeof outcome) => void)(outcome);
  if (p.windowId !== null) chrome.windows.remove(p.windowId).catch(() => undefined);
}

function timeoutOf(ms: number | undefined): number {
  if (!ms || !Number.isFinite(ms)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, ms));
}

async function openPrompt(id: string, tabId: number): Promise<number | null> {
  const width = 420;
  const height = 560;
  let left: number | undefined;
  let top: number | undefined;
  try {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    if (win.left !== undefined && win.width !== undefined && win.top !== undefined) {
      left = Math.round(win.left + (win.width - width) / 2);
      top = Math.round(win.top + 80);
    }
  } catch {
    // Default placement.
  }
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(`prompt.html?id=${encodeURIComponent(id)}`),
    type: 'popup',
    width,
    height,
    left,
    top,
    focused: true,
  });
  return win?.id ?? null;
}

/** Whether the page should present Arx as a platform authenticator. */
export async function passkeysAvailable(): Promise<boolean> {
  const settings = await getSettings();
  if (!settings.passkeys) return false;
  return (await getVault()).status !== 'logged-out';
}

function senderOrigin(sender: chrome.runtime.MessageSender): string | null {
  // The shim runs in the top frame only; anything else is handled by the browser.
  if (sender.frameId !== 0 || !sender.tab?.id || !sender.origin) return null;
  return sender.origin;
}

async function start<P extends Pending>(
  base: Omit<P, 'resolve' | 'windowId' | 'timer'>,
  timeoutMs: number | undefined,
): Promise<P extends { resolve: (o: infer O) => void } ? O : never> {
  type O = P extends { resolve: (o: infer X) => void } ? X : never;
  const id = crypto.randomUUID();
  const outcome = new Promise<O>((resolve) => {
    const timer = setTimeout(() => finish(id, notAllowed('timed out')), timeoutOf(timeoutMs));
    pending.set(id, { ...base, resolve, windowId: null, timer } as unknown as Pending);
  });
  const windowId = await openPrompt(id, base.tabId).catch(() => null);
  const p = pending.get(id);
  if (p) {
    if (windowId === null) finish(id, notAllowed('could not open the Arx window'));
    else p.windowId = windowId;
  } else if (windowId !== null) {
    chrome.windows.remove(windowId).catch(() => undefined);
  }
  return outcome as never;
}

export async function handleCreate(
  sender: chrome.runtime.MessageSender,
  requestId: string,
  options: CreationOptionsJSON,
): Promise<CreateOutcome> {
  const origin = senderOrigin(sender);
  if (!origin || !(await passkeysAvailable()) || !canCreate(options)) return { kind: 'fallback' };
  let rpId: string;
  try {
    rpId = resolveRpId(origin, options.rp?.id);
  } catch {
    // Let the browser produce its own SecurityError.
    return { kind: 'fallback' };
  }
  return start<Extract<Pending, { kind: 'create' }>>(
    {
      kind: 'create',
      origin,
      rpId,
      tabId: sender.tab?.id ?? -1,
      documentId: sender.documentId,
      requestId,
      options,
    },
    options.timeout,
  );
}

export async function handleGet(
  sender: chrome.runtime.MessageSender,
  requestId: string,
  options: RequestOptionsJSON,
): Promise<GetOutcome> {
  const origin = senderOrigin(sender);
  if (!origin || !(await passkeysAvailable())) return { kind: 'fallback' };
  let rpId: string;
  try {
    rpId = resolveRpId(origin, options.rpId);
  } catch {
    return { kind: 'fallback' };
  }
  const vault = await getVault();
  if (vault.status === 'unlocked') {
    // Nothing to offer: no window, the browser carries on (security key, phone, other provider).
    const usable = selectCredentials(rpId, options, passkeysForRp(vault.snapshot().entries, rpId));
    if (usable.length === 0) return { kind: 'fallback' };
  }
  return start<Extract<Pending, { kind: 'get' }>>(
    {
      kind: 'get',
      origin,
      rpId,
      tabId: sender.tab?.id ?? -1,
      documentId: sender.documentId,
      requestId,
      options,
    },
    options.timeout,
  );
}

/** The page aborted (AbortSignal) or navigated away. */
export function abortRequest(tabId: number, requestId: string): void {
  for (const [id, p] of pending) {
    if (p.tabId === tabId && p.requestId === requestId) finish(id, notAllowed('aborted'));
  }
}

export function onTabRemoved(tabId: number): void {
  for (const [id, p] of pending) if (p.tabId === tabId) finish(id, notAllowed('tab closed'));
}

export function onWindowRemoved(windowId: number): void {
  for (const [id, p] of pending) if (p.windowId === windowId) finish(id, notAllowed('cancelled by the user'));
}

function userVerification(p: Pending): string {
  const uv =
    p.kind === 'create' ? p.options.authenticatorSelection?.userVerification : p.options.userVerification;
  return uv ?? 'preferred';
}

/** For the prompt window. */
export async function promptInfo(id: string): Promise<PasskeyPromptInfo | null> {
  const p = pending.get(id);
  if (!p) return null;
  const vault = await getVault();
  const locked = vault.status !== 'unlocked';
  const entries = locked ? [] : vault.snapshot().entries;
  const base = {
    id,
    kind: p.kind,
    origin: p.origin,
    rpId: p.rpId,
    locked,
  };
  if (p.kind === 'create') {
    const userName = p.options.user.name || p.options.user.displayName || '';
    const existing = passkeysForRp(entries, p.rpId);
    const excluded = new Set((p.options.excludeCredentials ?? []).map((c) => toB64Url(fromB64Url(c.id))));
    const home = locked ? null : findPasskeyHome(entries, p.origin, p.rpId, userName);
    // The suggested login first; any other login is reachable through the prompt's search.
    const candidates = passkeyHomeCandidates(entries, p.origin, p.rpId).sort(
      (a, b) => Number(b.id === home?.id) - Number(a.id === home?.id),
    );
    return {
      ...base,
      rpName: p.options.rp.name || p.rpId,
      userName,
      candidates: candidates.map((e) => ({
        entryId: e.id,
        name: e.item.name,
        userName: e.item.login.username,
      })),
      suggestedEntryId: home?.id ?? null,
      excluded: existing.some((r) => excluded.has(r.passkey.credentialId)),
    };
  }
  const usable = locked ? [] : selectCredentials(p.rpId, p.options, passkeysForRp(entries, p.rpId));
  return {
    ...base,
    rpName: usable[0]?.passkey.rpName || p.rpId,
    userName: '',
    candidates: usable.map((r) => ({
      entryId: r.entryId,
      name: r.itemName,
      userName: r.passkey.userName || r.passkey.userDisplayName,
      credentialId: r.passkey.credentialId,
    })),
    suggestedEntryId: null,
    excluded: false,
  };
}

function domError(e: unknown): { kind: 'error'; name: string; message: string } {
  if (e instanceof WebAuthnError) return { kind: 'error', name: e.domName, message: e.message };
  return notAllowed(e instanceof Error ? e.message : String(e));
}

/**
 * The user's answer. Throws (and keeps the request open) only for mistakes the prompt can correct, such as
 * a failed save the user may retry.
 */
export async function resolvePrompt(id: string, decision: PasskeyDecision): Promise<void> {
  const p = pending.get(id);
  if (!p) return;
  if (decision.action === 'cancel') return finish(id, notAllowed('cancelled by the user'));
  if (decision.action === 'fallback') return finish(id, { kind: 'fallback' });

  const vault = await getVault();
  if (vault.status !== 'unlocked') throw new Error('vault is locked');
  const entries = vault.snapshot().entries;

  if (p.kind === 'create' && decision.action === 'save') {
    let created: Awaited<ReturnType<typeof createCredential>>;
    try {
      created = await createCredential(p.origin, p.options, {
        existing: passkeysForRp(entries, p.rpId).map((r) => r.passkey),
        userVerified: userVerification(p) !== 'discouraged',
      });
    } catch (e) {
      return finish(id, domError(e));
    }
    const { passkey, response } = created;
    const target = decision.entryId ? vault.getEntry(decision.entryId) : undefined;
    let item: LoginItem;
    if (target && isLogin(target) && !target.item.trashedAt) {
      item = {
        ...target.item,
        login: {
          ...target.item.login,
          username: target.item.login.username || passkey.userName,
          passkeys: [...target.item.login.passkeys, passkey],
        },
      };
    } else {
      item = newLogin({
        name: passkey.rpName || p.rpId,
        login: { username: passkey.userName, uris: [{ uri: p.origin }], passkeys: [passkey] },
      });
    }
    // Throws to the prompt on failure (network, conflict): the user can retry or cancel.
    await vault.save(item, target ? target.id : undefined);
    return finish(id, { kind: 'ok', response });
  }

  if (p.kind === 'get' && decision.action === 'use') {
    const ref = selectCredentials(p.rpId, p.options, passkeysForRp(entries, p.rpId)).find(
      (r) => r.passkey.credentialId === decision.credentialId,
    );
    if (!ref) throw new Error('passkey not found');
    try {
      const response = await getAssertion(p.origin, p.options, ref.passkey, {
        userVerified: userVerification(p) !== 'discouraged',
      });
      return finish(id, { kind: 'ok', response });
    } catch (e) {
      return finish(id, domError(e));
    }
  }
  throw new Error('invalid decision');
}

/** The top frame committed a new document: the one that asked is gone. */
export function onTabNavigated(tabId: number, documentId: string | undefined): void {
  for (const [id, p] of pending) {
    if (p.tabId === tabId && (!documentId || p.documentId !== documentId)) {
      finish(id, notAllowed('page navigated away'));
    }
  }
}
