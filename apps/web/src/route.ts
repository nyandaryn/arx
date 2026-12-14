import { useCallback, useEffect, useState } from 'react';

export type View =
  | 'all'
  | 'favorites'
  | 'logins'
  | 'notes'
  | 'ssh'
  | 'servers'
  | 'codes'
  | 'passkeys'
  | 'trash'
  | 'folder'
  | 'import'
  | 'export'
  | 'settings'
  | 'generator'
  | 'extension';

export interface Route {
  view: View;
  folderId?: string;
  itemId?: string;
  mode?: 'edit' | 'new';
}

const VIEWS = new Set<View>([
  'all',
  'favorites',
  'logins',
  'notes',
  'ssh',
  'servers',
  'codes',
  'passkeys',
  'trash',
  'folder',
  'import',
  'export',
  'settings',
  'generator',
  'extension',
]);

export function parseHash(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?');
  const [view, folderId] = path.split('/');
  const params = new URLSearchParams(query);
  const route: Route = { view: VIEWS.has(view as View) ? (view as View) : 'all' };
  if (route.view === 'folder' && folderId) route.folderId = folderId;
  const item = params.get('item');
  if (item) route.itemId = item;
  const mode = params.get('mode');
  if (mode === 'edit' || mode === 'new') route.mode = mode;
  return route;
}

export function formatHash(route: Route): string {
  const path = route.view === 'folder' && route.folderId ? `folder/${route.folderId}` : route.view;
  const params = new URLSearchParams();
  if (route.itemId) params.set('item', route.itemId);
  if (route.mode) params.set('mode', route.mode);
  const query = params.toString();
  return `#/${path}${query ? `?${query}` : ''}`;
}

export function useRoute(): [Route, (next: Route, opts?: { replace?: boolean }) => void] {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const navigate = useCallback((next: Route, opts: { replace?: boolean } = {}) => {
    const hash = formatHash(next);
    if (opts.replace) window.history.replaceState(null, '', hash);
    else window.history.pushState(null, '', hash);
    setRoute(next);
  }, []);
  return [route, navigate];
}
