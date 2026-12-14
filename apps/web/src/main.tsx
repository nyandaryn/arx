import { type PersistedVault, Vault, type VaultStorage } from '@arx/core';
import { ArxProvider, localVaultService, type Platform, ToastProvider } from '@arx/ui';
import { createRoot } from 'react-dom/client';
import '@arx/ui/styles.css';
import './web.css';
import { App } from './App.tsx';
import { deviceName } from './device.ts';

const STORAGE_KEY = 'arx.vault';

/**
 * The session token and the encrypted cache live in localStorage, so a reload asks only for the master
 * password. The user key is never stored: it exists only in this page's memory.
 */
const storage: VaultStorage = {
  async load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as PersistedVault) : null;
    } catch {
      return null;
    }
  },
  async save(state) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      // Quota exceeded: keep working from memory; the next login fetches everything again.
      console.warn('could not persist the vault cache', e);
    }
  },
};

const platform: Platform = {
  kind: 'web',
  async copy(text) {
    await navigator.clipboard.writeText(text);
  },
  openUrl(url) {
    window.open(url, '_blank', 'noopener,noreferrer');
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

async function start() {
  const vault = await Vault.open({
    storage,
    device: { name: deviceName(), type: 'web' },
    defaultServerUrl: window.location.origin,
  });
  // A login goes to the server that served this page. Only a session already open can move to another
  // node of its cluster when this one fails (the CSP allows those, the nodes allow this page).
  if (vault.snapshot().status === 'logged-out' && vault.snapshot().serverUrl !== window.location.origin) {
    await vault.setServerUrl(window.location.origin);
  }
  const root = document.getElementById('root');
  if (!root) throw new Error('#root missing');
  createRoot(root).render(
    <ArxProvider vault={localVaultService(vault)} platform={platform}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </ArxProvider>,
  );
}

void start();
