import type { VaultSnapshot } from '@arx/core';
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { Platform, VaultService } from './service.ts';

const VaultContext = createContext<VaultService | null>(null);
const PlatformContext = createContext<Platform | null>(null);

export function ArxProvider(props: { vault: VaultService; platform: Platform; children: ReactNode }) {
  return (
    <VaultContext.Provider value={props.vault}>
      <PlatformContext.Provider value={props.platform}>{props.children}</PlatformContext.Provider>
    </VaultContext.Provider>
  );
}

export function useVault(): VaultService {
  const v = useContext(VaultContext);
  if (!v) throw new Error('useVault outside ArxProvider');
  return v;
}

export function usePlatform(): Platform {
  const p = useContext(PlatformContext);
  if (!p) throw new Error('usePlatform outside ArxProvider');
  return p;
}

export function useSnapshot(): VaultSnapshot {
  const vault = useVault();
  return useSyncExternalStore(vault.subscribe, vault.snapshot, vault.snapshot);
}

/** Current time, re-rendering every `intervalMs` (TOTP countdowns). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    // Align to the next whole second so every countdown on screen changes together.
    const first = setTimeout(
      () => {
        tick();
        timer = setInterval(tick, intervalMs);
      },
      intervalMs - (Date.now() % intervalMs),
    );
    let timer: ReturnType<typeof setInterval> | undefined;
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}
