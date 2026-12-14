/**
 * Service worker entry. Every listener is registered synchronously at the top level, as MV3 requires for
 * events that wake a stopped worker; handlers then await the lazily opened vault.
 */
import { generatePassword } from '@arx/core';
import type { ContentMessage, PageState, PortMessage, RpcRequest } from '../shared/messages.ts';
import { autofillActiveTab, matchesForUrl, sendToFrame } from './autofill.ts';
import { initBadgeStyle, updateActiveBadges, updateBadge } from './badge.ts';
import { copyFromWorker, handleClipboardAlarm } from './clipboard.ts';
import { forgetInlineTab, registerInline } from './inline.ts';
import { applyIdleSettings, ensureSyncAlarm, handleSyncAlarm, onIdleState } from './lock.ts';
import {
  abortRequest,
  handleCreate,
  handleGet,
  onTabNavigated,
  onTabRemoved,
  onWindowRemoved,
  passkeysAvailable,
} from './passkeys.ts';
import { handleRpc, pageOf } from './rpc.ts';
import { forgetTab, hasPending, onSubmitted, rememberUsername } from './save.ts';
import { getSettings, getVault, onVaultChange } from './state.ts';

// ------------------------------------------------------------------------------------------- messages

async function handleContent(
  message: ContentMessage,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  const tabId = sender.tab?.id;
  const url = sender.url;
  if (tabId === undefined || tabId < 0 || !url) return null;
  switch (message.type) {
    case 'cs:page-ready': {
      const [vault, settings] = await Promise.all([getVault(), getSettings()]);
      const state: PageState = {
        frameId: sender.frameId ?? 0,
        matches: vault.status === 'unlocked' ? (await matchesForUrl(url)).length : 0,
        locked: vault.status === 'locked',
        saveBar: sender.frameId === 0 && (await hasPending(tabId)),
        inlineMenu: settings.inlineMenu && vault.status !== 'logged-out',
      };
      return state;
    }
    case 'cs:submitted':
      await onSubmitted(tabId, url, String(message.username ?? ''), String(message.password ?? ''));
      return null;
    case 'cs:username':
      await rememberUsername(tabId, url, String(message.username ?? ''));
      return null;
    case 'cs:webauthn-available':
      return passkeysAvailable();
    case 'cs:webauthn-create':
      return handleCreate(sender, String(message.requestId), message.options).catch(() => ({
        kind: 'fallback',
      }));
    case 'cs:webauthn-get':
      return handleGet(sender, String(message.requestId), message.options).catch(() => ({
        kind: 'fallback',
      }));
    case 'cs:webauthn-abort':
      abortRequest(tabId, String(message.requestId));
      return null;
    case 'cs:inline-open':
      registerInline(String(message.nonce), tabId, sender.frameId ?? 0);
      return true;
    default:
      return null;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || typeof message !== 'object' || message === null) return;
  if ((message as { target?: unknown }).target === 'offscreen') return;
  const type = (message as { type?: unknown }).type;
  if (type === 'rpc') {
    void handleRpc(message as RpcRequest, sender).then(sendResponse);
    return true;
  }
  // `cs:*` only from content scripts; extension pages have their own entry point above.
  if (typeof type === 'string' && type.startsWith('cs:') && pageOf(sender) === null && sender.tab) {
    handleContent(message as ContentMessage, sender).then(sendResponse, (e) => {
      console.error('content message', type, e);
      sendResponse(null);
    });
    return true;
  }
  return;
});

// ---------------------------------------------------------------------------------------------- ports

const ports = new Map<chrome.runtime.Port, 'trusted' | 'framed'>();

function post(port: chrome.runtime.Port, level: 'trusted' | 'framed', snapshot: () => PortMessage): void {
  try {
    port.postMessage(level === 'trusted' ? snapshot() : ({ type: 'changed' } satisfies PortMessage));
  } catch {
    ports.delete(port);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  const level = port.sender ? pageOf(port.sender) : null;
  if (port.name !== 'vault' || !level) {
    port.disconnect();
    return;
  }
  ports.set(port, level);
  port.onDisconnect.addListener(() => ports.delete(port));
  void getVault().then((vault) => {
    if (ports.has(port)) post(port, level, () => ({ type: 'snapshot', snapshot: vault.snapshot() }));
  });
});

onVaultChange((vault) => {
  let snapshot: PortMessage | undefined;
  const lazy = () => {
    snapshot ??= { type: 'snapshot', snapshot: vault.snapshot() };
    return snapshot;
  };
  for (const [port, level] of ports) post(port, level, lazy);
  void updateActiveBadges();
});

// ------------------------------------------------------------------------------------- tabs & windows

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId).then(
    (tab) => updateBadge(tabId, tab.url),
    () => undefined,
  );
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tab.active && (change.url || change.status === 'complete')) void updateBadge(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetTab(tabId);
  forgetInlineTab(tabId);
  onTabRemoved(tabId);
});

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => {
  if (frameId === 0) onTabNavigated(tabId, documentId);
});

chrome.windows.onRemoved.addListener((windowId) => onWindowRemoved(windowId));

// ------------------------------------------------------------------------------- alarms, idle, settings

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    if (await handleClipboardAlarm(alarm)) return;
    await handleSyncAlarm(alarm);
  })();
});

chrome.idle.onStateChanged.addListener((state) => void onIdleState(state));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) void applyIdleSettings();
});

// --------------------------------------------------------------------------- commands & context menus

async function openPopup(): Promise<void> {
  try {
    await chrome.action.openPopup();
  } catch {
    // No focused window.
  }
}

async function autofillOrUnlock(): Promise<void> {
  if ((await autofillActiveTab()) === 'locked') await openPopup();
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'autofill') void autofillOrUnlock();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'arx', title: 'Arx', contexts: ['page', 'editable', 'frame'] });
    chrome.contextMenus.create({
      id: 'arx-autofill',
      parentId: 'arx',
      title: 'Заполнить логин',
      contexts: ['page', 'editable', 'frame'],
    });
    chrome.contextMenus.create({
      id: 'arx-generate',
      parentId: 'arx',
      title: 'Сгенерировать пароль',
      contexts: ['editable'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  const tabId = tab.id;
  if (info.menuItemId === 'arx-autofill') void autofillOrUnlock();
  if (info.menuItemId === 'arx-generate') {
    void (async () => {
      const password = generatePassword();
      await sendToFrame(tabId, info.frameId ?? 0, { type: 'tab:insert-password', password });
      await copyFromWorker(password, true);
    })();
  }
});

// ---------------------------------------------------------------------------------------- start-up

initBadgeStyle();
void applyIdleSettings();
void ensureSyncAlarm();
void getVault().then(() => updateActiveBadges());
