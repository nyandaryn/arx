/** Toolbar badge: how many saved logins match the active tab. */
import { matchesForUrl } from './autofill.ts';
import { getVault } from './state.ts';

export async function updateBadge(tabId: number, url: string | undefined): Promise<void> {
  const vault = await getVault();
  let text = '';
  if (vault.status === 'unlocked' && url) {
    const n = (await matchesForUrl(url)).length;
    text = n === 0 ? '' : n > 9 ? '9+' : String(n);
  }
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setTitle({
      tabId,
      title:
        vault.status === 'locked'
          ? 'Arx — заблокирован'
          : vault.status === 'logged-out'
            ? 'Arx — вход'
            : 'Arx',
    });
  } catch {
    // The tab is gone.
  }
}

export async function updateActiveBadges(): Promise<void> {
  const tabs = await chrome.tabs.query({ active: true });
  await Promise.all(tabs.map((t) => (t.id === undefined ? undefined : updateBadge(t.id, t.url))));
}

export function initBadgeStyle(): void {
  void chrome.action.setBadgeBackgroundColor({ color: '#3355d6' });
  void chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
}
