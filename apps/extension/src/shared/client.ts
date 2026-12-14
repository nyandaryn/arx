/**
 * Client side of the worker RPC for extension pages, and `VaultService` / `Platform` over it so the shared
 * React screens run unchanged in the popup and prompt windows.
 */
import type { VaultEntry, VaultItem, VaultSnapshot } from '@arx/core';
import type { ServerInfo, SessionInfo, TwoFactorSetupResponse } from '@arx/shared';
import type { Platform, VaultService } from '@arx/ui/service';
import { deserializeError, type PortMessage, type RpcRequest, type RpcResult } from './messages.ts';

export async function rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
  const request: RpcRequest = { type: 'rpc', method, args };
  const result = (await chrome.runtime.sendMessage(request)) as RpcResult<T> | undefined;
  if (!result) throw new Error('Arx: фоновый процесс не ответил');
  if (!result.ok) throw deserializeError(result.error);
  return result.value;
}

/**
 * Keeps the worker alive while the page is open (MV3 stops an idle worker after 30 s; messages reset the
 * timer) and passes every worker push (snapshots, change pings) to `onMessage`.
 */
export function connectVault(onMessage: (m: PortMessage) => void): () => void {
  let port: chrome.runtime.Port | null = null;
  let closed = false;
  const open = () => {
    if (closed) return;
    port = chrome.runtime.connect({ name: 'vault' });
    port.onMessage.addListener((m: PortMessage) => onMessage(m));
    // The worker restarted: reconnect, which also re-sends the current state.
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(open, 300);
    });
  };
  open();
  const ping = setInterval(() => void rpc('ping').catch(() => undefined), 20_000);
  return () => {
    closed = true;
    clearInterval(ping);
    port?.disconnect();
  };
}

const EMPTY: VaultSnapshot = {
  status: 'logged-out',
  serverUrl: '',
  activeUrl: '',
  nodes: [],
  email: '',
  account: null,
  entries: [],
  problems: [],
  syncing: false,
  lastSyncAt: null,
  syncError: null,
  sessionRejected: false,
};

/** `VaultService` backed by the worker's vault. `ready` resolves with the first snapshot. */
export class RemoteVault implements VaultService {
  private current = EMPTY;
  private listeners = new Set<() => void>();
  readonly ready: Promise<void>;

  constructor() {
    let markReady: () => void = () => {};
    this.ready = new Promise((resolve) => {
      markReady = resolve;
    });
    connectVault((m) => {
      if (m.type !== 'snapshot') return;
      this.current = m.snapshot;
      markReady();
      for (const l of this.listeners) l();
    });
  }

  snapshot = (): VaultSnapshot => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  serverInfo = (url: string) => rpc<ServerInfo>('serverInfo', url);
  setServerUrl = (url: string) => rpc<void>('setServerUrl', url);
  login = (url: string, email: string, password: string, opts?: { totp?: string; recoveryCode?: string }) =>
    rpc<void>('login', url, email, password, opts);
  register = (url: string, email: string, password: string, opts?: { invite?: string }) =>
    rpc<void>('register', url, email, password, opts);
  unlock = (password: string) => rpc<void>('unlock', password);
  lock = () => rpc<void>('lock');
  logout = () => rpc<void>('logout');
  sync = () => rpc<void>('sync');
  save = (item: VaultItem, id?: string) => rpc<VaultEntry>('save', item, id);
  remove = (id: string) => rpc<void>('remove', id);
  trash = (id: string) => rpc<void>('trash', id);
  restore = (id: string) => rpc<void>('restore', id);
  importItems = (items: VaultItem[], sourceIds?: string[]) => rpc<number>('importItems', items, sourceIds);
  verifyPassword = (password: string) => rpc<boolean>('verifyPassword', password);
  changePassword = (current: string, next: string) => rpc<void>('changePassword', current, next);
  rotateKey = (password: string) => rpc<void>('rotateKey', password);
  sessions = () => rpc<SessionInfo[]>('sessions');
  revokeSession = (id: string) => rpc<void>('revokeSession', id);
  twoFactorSetup = (password: string) => rpc<TwoFactorSetupResponse>('twoFactorSetup', password);
  twoFactorEnable = (code: string) => rpc<string>('twoFactorEnable', code);
  twoFactorDisable = (password: string, code: string) => rpc<void>('twoFactorDisable', password, code);
  deleteAccount = (password: string) => rpc<void>('deleteAccount', password);
}

export const extensionPlatform: Platform = {
  kind: 'extension',
  async copy(text, opts) {
    await navigator.clipboard.writeText(text);
    if (opts?.sensitive) await rpc('clipboardCopied').catch(() => undefined);
  },
  openUrl(url) {
    void chrome.tabs.create({ url });
  },
  download(filename, content, mime) {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
