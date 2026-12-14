/**
 * The worker's vault and settings.
 *
 * Invariants:
 * - One `Vault` per worker instance, opened lazily; every handler awaits `getVault()`.
 * - Persistent state (chrome.storage.local) holds only ciphertext and the session token.
 * - The user key is kept in chrome.storage.session (memory only, extension contexts only) while unlocked,
 *   so the vault survives the worker being stopped and restarted; it disappears when the browser closes.
 */
import { fromB64Url, type PersistedVault, toB64Url, Vault, type VaultStorage } from '@arx/core';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../shared/messages.ts';

const VAULT_KEY = 'vault';
const SETTINGS_KEY = 'settings';
const SESSION_KEY = 'userKey';

const storage: VaultStorage = {
  async load() {
    const data = await chrome.storage.local.get(VAULT_KEY);
    return (data[VAULT_KEY] as PersistedVault | undefined) ?? null;
  },
  async save(state) {
    await chrome.storage.local.set({ [VAULT_KEY]: state });
  },
};

async function deviceName(): Promise<string> {
  const names: Record<string, string> = {
    linux: 'Linux',
    win: 'Windows',
    mac: 'macOS',
    cros: 'ChromeOS',
    android: 'Android',
  };
  try {
    const { os } = await chrome.runtime.getPlatformInfo();
    return `Расширение Chrome · ${names[os] ?? os}`;
  } catch {
    return 'Расширение Chrome';
  }
}

let opening: Promise<Vault> | null = null;
const vaultListeners = new Set<(vault: Vault) => void>();

/** Called on every vault change once the vault is open (badge, ports, key persistence). */
export function onVaultChange(listener: (vault: Vault) => void): void {
  vaultListeners.add(listener);
}

export function getVault(): Promise<Vault> {
  opening ??= (async () => {
    const vault = await Vault.open({
      storage,
      device: { name: await deviceName(), type: 'extension' },
      defaultServerUrl: '',
    });
    const saved = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as string | undefined;
    if (saved && vault.status === 'locked') {
      try {
        await vault.unlockWithRawKey(fromB64Url(saved));
      } catch {
        await chrome.storage.session.remove(SESSION_KEY);
      }
    }
    let lastStatus = vault.status;
    vault.subscribe(() => {
      const status = vault.status;
      if (status !== lastStatus) {
        lastStatus = status;
        if (status === 'unlocked') {
          void chrome.storage.session.set({ [SESSION_KEY]: toB64Url(vault.exportUserKey()) });
        } else {
          void chrome.storage.session.remove(SESSION_KEY);
        }
      }
      for (const listener of vaultListeners) {
        try {
          listener(vault);
        } catch (e) {
          console.error('vault listener', e);
        }
      }
    });
    return vault;
  })();
  return opening;
}

// -------------------------------------------------------------------------------------------- settings

export async function getSettings(): Promise<ExtensionSettings> {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined) };
}

export async function updateSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

// ------------------------------------------------------------------------------------- usage ordering

const USAGE_KEY = 'usage';

/** Last-used times of logins, for ordering autofill candidates. Local only, never synced. */
export async function markUsed(entryId: string): Promise<void> {
  const data = (await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] as Record<string, number> | undefined;
  await chrome.storage.local.set({ [USAGE_KEY]: { ...data, [entryId]: Date.now() } });
}

export async function usage(): Promise<Record<string, number>> {
  return ((await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] as Record<string, number> | undefined) ?? {};
}
