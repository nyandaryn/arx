/**
 * Clipboard writes from the worker go through an offscreen document (a worker has no DOM). Secrets are
 * wiped after the configured delay; the wipe is unconditional, as in other password managers, because
 * the extension cannot read the clipboard to check what is there now.
 */
import { getSettings } from './state.ts';

const CLEAR_ALARM = 'clipboard-clear';
const OFFSCREEN_URL = 'offscreen.html';

let creating: Promise<void> | null = null;

async function ensureOffscreen(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (contexts.length > 0) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.CLIPBOARD],
      justification: 'Copy passwords and 2FA codes, and clear them later',
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

async function writeViaOffscreen(text: string): Promise<void> {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'copy', text });
}

/** Schedules a wipe of a secret just copied (by the worker, or by an extension page itself). */
export async function scheduleClear(): Promise<void> {
  const { clipboardClearSeconds } = await getSettings();
  if (clipboardClearSeconds <= 0) return;
  // Alarms fire no sooner than 30 s after creation.
  await chrome.alarms.create(CLEAR_ALARM, { delayInMinutes: Math.max(0.5, clipboardClearSeconds / 60) });
}

export async function copyFromWorker(text: string, sensitive: boolean): Promise<void> {
  await writeViaOffscreen(text);
  if (sensitive) await scheduleClear();
}

export async function handleClipboardAlarm(alarm: chrome.alarms.Alarm): Promise<boolean> {
  if (alarm.name !== CLEAR_ALARM) return false;
  await writeViaOffscreen('');
  return true;
}
