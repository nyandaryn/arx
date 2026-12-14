/**
 * Auto-lock. The vault locks when the system has been idle for the configured time or the screen locks;
 * closing the browser always locks it, because the user key lives only in chrome.storage.session.
 */
import { getSettings, getVault } from './state.ts';

const SYNC_ALARM = 'sync';
const SYNC_MINUTES = 5;

export async function applyIdleSettings(): Promise<void> {
  const { lockMinutes } = await getSettings();
  // The interval is global for the extension; with lock-on-idle off it only matters for "locked" events.
  chrome.idle.setDetectionInterval(Math.max(15, Math.round((lockMinutes > 0 ? lockMinutes : 240) * 60)));
}

export async function onIdleState(state: `${chrome.idle.IdleState}`): Promise<void> {
  const settings = await getSettings();
  const lock =
    (state === 'locked' && settings.lockOnSystemLock) || (state === 'idle' && settings.lockMinutes > 0);
  if (!lock) return;
  const vault = await getVault();
  if (vault.status === 'unlocked') vault.lock();
}

export async function ensureSyncAlarm(): Promise<void> {
  if (!(await chrome.alarms.get(SYNC_ALARM))) {
    await chrome.alarms.create(SYNC_ALARM, { periodInMinutes: SYNC_MINUTES });
  }
}

export async function handleSyncAlarm(alarm: chrome.alarms.Alarm): Promise<boolean> {
  if (alarm.name !== SYNC_ALARM) return false;
  const vault = await getVault();
  if (vault.status === 'unlocked') await vault.sync().catch(() => undefined);
  return true;
}
