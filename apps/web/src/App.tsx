import { AuthScreen, Brand, UnlockScreen, useSnapshot, useVault } from '@arx/ui';
import { Puzzle } from 'lucide-react';
import { useEffect, useSyncExternalStore } from 'react';
import { useAutoLock } from './autolock.ts';
import { ExtensionPage } from './ExtensionPage.tsx';
import { parseHash } from './route.ts';
import { VaultLayout } from './VaultLayout.tsx';

const SYNC_INTERVAL_MS = 2 * 60_000;

function subscribeHash(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

export function App() {
  const snapshot = useSnapshot();
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash);
  const vault = useVault();
  const unlocked = snapshot.status === 'unlocked';
  useAutoLock(unlocked, () => void vault.lock());

  // Keep the vault fresh while it is open and visible.
  useEffect(() => {
    if (!unlocked) return;
    const sync = () => {
      if (document.visibilityState === 'visible') vault.sync().catch(() => {});
    };
    const timer = setInterval(sync, SYNC_INTERVAL_MS);
    window.addEventListener('focus', sync);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', sync);
    };
  }, [unlocked, vault]);

  useEffect(() => {
    document.title = snapshot.status === 'unlocked' ? 'Arx — хранилище' : 'Arx';
  }, [snapshot.status]);

  // The extension is installed before signing in, so its page is open to everyone.
  if (!unlocked && parseHash(hash).view === 'extension') {
    return (
      <div className="install-wrap">
        <div className="install stack-lg">
          <Brand />
          <h1>Расширение</h1>
          <ExtensionPage />
          <a href="#/all">Вернуться ко входу</a>
        </div>
      </div>
    );
  }
  if (snapshot.status === 'logged-out') {
    return (
      <AuthScreen
        serverEditable={false}
        footer={
          <a className="row-flex small" href="#/extension">
            <Puzzle size={15} /> Установить расширение для браузера
          </a>
        }
      />
    );
  }
  if (snapshot.status === 'locked') return <UnlockScreen />;
  return <VaultLayout />;
}
