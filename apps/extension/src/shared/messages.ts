/**
 * Messages between the extension's contexts.
 *
 *   extension pages (popup, prompt, save bar, inline menu) ──rpc──▶ service worker   (trusted)
 *   content script ──cs:*──▶ service worker                                            (untrusted: the page)
 *   service worker ──tab:*──▶ content script
 *
 * The service worker decides trust by the sender, never by the message: content-script senders get only
 * the `cs:*` handlers, and their origin is taken from `sender`, not from anything they claim.
 */
import type {
  AuthenticationResponseJSON,
  CreationOptionsJSON,
  RegistrationResponseJSON,
  RequestOptionsJSON,
} from '@arx/core';

export interface SerializedError {
  name: string;
  message: string;
  code?: string;
}

export type RpcResult<T = unknown> = { ok: true; value: T } | { ok: false; error: SerializedError };

export interface RpcRequest {
  type: 'rpc';
  method: string;
  args: unknown[];
}

// ------------------------------------------------------------------------------------ content → worker

export interface PageState {
  /** Frame id of the sender, so the frame can address the worker about itself (inline menu). */
  frameId: number;
  /** How many saved logins match this frame (0 when locked or logged out). */
  matches: number;
  locked: boolean;
  /** The save bar should be shown in this (top) frame. */
  saveBar: boolean;
  inlineMenu: boolean;
}

export type ContentMessage =
  | { type: 'cs:page-ready' }
  | { type: 'cs:submitted'; username: string; password: string }
  | { type: 'cs:username'; username: string }
  | { type: 'cs:webauthn-available' }
  | { type: 'cs:webauthn-create'; requestId: string; options: CreationOptionsJSON }
  | { type: 'cs:webauthn-get'; requestId: string; options: RequestOptionsJSON }
  | { type: 'cs:webauthn-abort'; requestId: string }
  /** The frame is about to show the inline menu, which will present `nonce` (from its URL) to act here. */
  | { type: 'cs:inline-open'; nonce: string };

export type WebAuthnOutcome<T> =
  | { kind: 'ok'; response: T }
  /** Let the browser handle it (another authenticator, or Arx cannot serve it). */
  | { kind: 'fallback' }
  | { kind: 'error'; name: string; message: string };

export type CreateOutcome = WebAuthnOutcome<RegistrationResponseJSON>;
export type GetOutcome = WebAuthnOutcome<AuthenticationResponseJSON>;

// ------------------------------------------------------------------------------------ worker → content

export interface FillPayload {
  username: string;
  password: string;
  totp: string | null;
}

export type TabMessage =
  | { type: 'tab:fill'; fill: FillPayload }
  | { type: 'tab:save-bar'; show: boolean }
  /** The height the save bar's content needs; the frame cannot size itself. */
  | { type: 'tab:save-bar-height'; height: number }
  | { type: 'tab:inline-close' }
  | { type: 'tab:state'; state: PageState }
  /** Context menu "generate password": into the focused password field(s) of the clicked frame. */
  | { type: 'tab:insert-password'; password: string }
  /** Asked right after an unlock in the popup: a login typed into this frame's form, not yet submitted. */
  | { type: 'tab:collect-login' };

/** Reply to `tab:collect-login`. */
export interface TypedLogin {
  username: string;
  password: string;
}

/** Pushed over long-lived ports: full snapshots to trusted pages, bare change pings to framed ones. */
export type PortMessage =
  | { type: 'snapshot'; snapshot: import('@arx/core').VaultSnapshot }
  | { type: 'changed' };

/** Item summary for the inline menu: no secrets leave the worker for it. */
export interface InlineEntry {
  id: string;
  name: string;
  username: string;
}

export interface InlineState {
  status: 'logged-out' | 'locked' | 'unlocked';
  entries: InlineEntry[];
}

// ------------------------------------------------------------------------- page world ⇄ content script

/** `window.postMessage` envelope between the MAIN-world WebAuthn shim and the content script. */
export const PAGE_CHANNEL = 'arx-webauthn-v1';

export type PageRequest =
  | { channel: typeof PAGE_CHANNEL; dir: 'to-cs'; id: string; kind: 'available' }
  | { channel: typeof PAGE_CHANNEL; dir: 'to-cs'; id: string; kind: 'create'; options: CreationOptionsJSON }
  | { channel: typeof PAGE_CHANNEL; dir: 'to-cs'; id: string; kind: 'get'; options: RequestOptionsJSON }
  | { channel: typeof PAGE_CHANNEL; dir: 'to-cs'; id: string; kind: 'abort' };

export interface PageResponse {
  channel: typeof PAGE_CHANNEL;
  dir: 'to-page';
  id: string;
  result: CreateOutcome | GetOutcome | { kind: 'available'; available: boolean };
}

// -------------------------------------------------------------------------------------------- settings

export interface ExtensionSettings {
  /** Minutes of system idle before locking; 0 = only when the browser closes. */
  lockMinutes: number;
  /** Lock when the OS screen locks. */
  lockOnSystemLock: boolean;
  /** Seconds before a copied secret is wiped from the clipboard; 0 = never. */
  clipboardClearSeconds: number;
  /** Act as a passkey provider on websites. */
  passkeys: boolean;
  /** Offer to save or update passwords after a login form is submitted. */
  offerToSave: boolean;
  /** Suggestions under login fields. */
  inlineMenu: boolean;
  /**
   * Sites where saving is never offered, their subdomains included. "Never for this site" adds the page's
   * host (`www.` aside); older entries are registrable domains and keep covering the whole domain.
   */
  neverSave: string[];
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  lockMinutes: 30,
  lockOnSystemLock: true,
  clipboardClearSeconds: 60,
  passkeys: true,
  offerToSave: true,
  inlineMenu: true,
  neverSave: [],
};

export interface PendingSave {
  kind: 'add' | 'update';
  host: string;
  url: string;
  username: string;
  /** For `update`: the login whose password changes. */
  entryId?: string;
  entryName?: string;
  locked: boolean;
}

export interface PasskeyPromptInfo {
  id: string;
  kind: 'create' | 'get';
  origin: string;
  rpId: string;
  rpName: string;
  userName: string;
  locked: boolean;
  /** create: logins the passkey could join; get: the usable passkeys. */
  candidates: { entryId: string; name: string; userName: string; credentialId?: string }[];
  /** create: the suggested login to join, if any. */
  suggestedEntryId: string | null;
  /** create: Arx already holds a credential the site excluded (re-registration of the same account). */
  excluded: boolean;
}

export type PasskeyDecision =
  | { action: 'save'; entryId: string | null }
  | { action: 'use'; credentialId: string }
  | { action: 'fallback' }
  | { action: 'cancel' };

export function serializeError(e: unknown): SerializedError {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return { name: e.name, message: e.message, ...(typeof code === 'string' ? { code } : {}) };
  }
  return { name: 'Error', message: String(e) };
}

export function deserializeError(s: SerializedError): Error {
  const e = new Error(s.message) as Error & { code?: string };
  e.name = s.name;
  if (s.code) e.code = s.code;
  return e;
}
