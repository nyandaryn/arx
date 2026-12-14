/**
 * What the shared screens need from their host. The web vault implements `VaultService` with a `Vault`
 * in the page; the extension popup implements it by messaging the background service worker, which owns
 * the vault there.
 */
import { ApiClient, type Vault, type VaultEntry, type VaultItem, type VaultSnapshot } from '@arx/core';
import type { ServerInfo, SessionInfo, TwoFactorSetupResponse } from '@arx/shared';

export interface VaultService {
  snapshot(): VaultSnapshot;
  subscribe(listener: () => void): () => void;

  serverInfo(serverUrl: string): Promise<ServerInfo>;
  setServerUrl(url: string): Promise<void>;
  login(
    serverUrl: string,
    email: string,
    password: string,
    opts?: { totp?: string; recoveryCode?: string },
  ): Promise<void>;
  register(serverUrl: string, email: string, password: string, opts?: { invite?: string }): Promise<void>;
  unlock(password: string): Promise<void>;
  lock(): Promise<void>;
  logout(): Promise<void>;
  sync(): Promise<void>;

  save(item: VaultItem, id?: string): Promise<VaultEntry>;
  remove(id: string): Promise<void>;
  trash(id: string): Promise<void>;
  restore(id: string): Promise<void>;
  /** `sourceIds`: the items' ids in the file they came from, so that links between them survive. */
  importItems(items: VaultItem[], sourceIds?: string[]): Promise<number>;

  verifyPassword(password: string): Promise<boolean>;
  changePassword(currentPassword: string, newPassword: string): Promise<void>;
  rotateKey(password: string): Promise<void>;
  sessions(): Promise<SessionInfo[]>;
  revokeSession(id: string): Promise<void>;
  twoFactorSetup(password: string): Promise<TwoFactorSetupResponse>;
  /** Returns the recovery code. */
  twoFactorEnable(code: string): Promise<string>;
  twoFactorDisable(password: string, code: string): Promise<void>;
  deleteAccount(password: string): Promise<void>;
}

export interface Platform {
  kind: 'web' | 'extension';
  copy(text: string, opts?: { sensitive?: boolean }): Promise<void>;
  openUrl(url: string): void;
  download(filename: string, content: string, mime: string): void;
}

/** `VaultService` over an in-process `Vault` (web vault; the extension worker's RPC target). */
export function localVaultService(vault: Vault, fetchFn?: typeof fetch): VaultService {
  return {
    snapshot: () => vault.snapshot(),
    subscribe: (l) => vault.subscribe(l),
    serverInfo: (url) => new ApiClient(url, null, fetchFn).info(),
    setServerUrl: (url) => vault.setServerUrl(url),
    login: (url, email, password, opts) => vault.login(url, email, password, opts),
    register: (url, email, password, opts) => vault.register(url, email, password, opts),
    unlock: (password) => vault.unlock(password),
    lock: async () => vault.lock(),
    logout: () => vault.logout(),
    sync: () => vault.sync(),
    save: (item, id) => vault.save(item, id),
    remove: (id) => vault.remove(id),
    trash: (id) => vault.trash(id),
    restore: (id) => vault.restore(id),
    importItems: (items, sourceIds) => vault.importItems(items, undefined, sourceIds),
    verifyPassword: (password) => vault.verifyPassword(password),
    changePassword: (current, next) => vault.changePassword(current, next),
    rotateKey: (password) => vault.rotateUserKey(password),
    sessions: async () => (await vault.call((api) => api.sessions())).sessions,
    revokeSession: async (id) => {
      await vault.call((api) => api.revokeSession(id), { retry: false });
    },
    twoFactorSetup: async (password) => {
      const authKey = await vault.authKeyFor(password);
      return vault.call((api) => api.twoFactorSetup(authKey), { retry: false });
    },
    twoFactorEnable: async (code) => {
      const { recoveryCode } = await vault.call((api) => api.twoFactorEnable(code), { retry: false });
      await vault.refreshAccount();
      return recoveryCode;
    },
    twoFactorDisable: async (password, code) => {
      const authKey = await vault.authKeyFor(password);
      await vault.call((api) => api.twoFactorDisable({ authKey, code }), { retry: false });
      await vault.refreshAccount();
    },
    deleteAccount: async (password) => {
      const authKey = await vault.authKeyFor(password);
      await vault.call((api) => api.deleteAccount(authKey), { retry: false });
      await vault.logout();
    },
  };
}
