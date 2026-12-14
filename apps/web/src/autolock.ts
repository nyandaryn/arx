import { useEffect, useRef, useState } from 'react';

const KEY = 'arx.web.autolockMinutes';
export const AUTOLOCK_CHOICES = [1, 5, 15, 30, 60, 240] as const;
const DEFAULT_MINUTES = 15;

export function getAutoLockMinutes(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    return AUTOLOCK_CHOICES.includes(v as (typeof AUTOLOCK_CHOICES)[number]) ? v : DEFAULT_MINUTES;
  } catch {
    return DEFAULT_MINUTES;
  }
}

export function setAutoLockMinutes(minutes: number): void {
  try {
    localStorage.setItem(KEY, String(minutes));
  } catch {
    // Falls back to the default next time.
  }
  window.dispatchEvent(new Event('arx-autolock'));
}

export function useAutoLockMinutes(): number {
  const [minutes, setMinutes] = useState(getAutoLockMinutes);
  useEffect(() => {
    const update = () => setMinutes(getAutoLockMinutes());
    window.addEventListener('arx-autolock', update);
    return () => window.removeEventListener('arx-autolock', update);
  }, []);
  return minutes;
}

/** Locks the vault after a period without keyboard or pointer activity in this tab. */
export function useAutoLock(active: boolean, lock: () => void): void {
  const minutes = useAutoLockMinutes();
  const lockRef = useRef(lock);
  lockRef.current = lock;
  useEffect(() => {
    if (!active) return;
    let last = Date.now();
    const touch = () => {
      last = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove'] as const;
    for (const e of events) window.addEventListener(e, touch, { passive: true });
    const timer = setInterval(() => {
      if (Date.now() - last > minutes * 60_000) lockRef.current();
    }, 10_000);
    return () => {
      for (const e of events) window.removeEventListener(e, touch);
      clearInterval(timer);
    };
  }, [active, minutes]);
}
