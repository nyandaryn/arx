import {
  displayHost,
  type EditableItem,
  isLogin,
  newLogin,
  parseTotp,
  parseWebUrl,
  searchEntries,
  type VaultEntry,
} from '@arx/core';
import {
  AuthScreen,
  Brand,
  Button,
  CodesView,
  CopyButton,
  decodeQrFromImage,
  describeError,
  GeneratorPanel,
  IconButton,
  ItemDetail,
  ItemEditor,
  ItemRow,
  UnlockScreen,
  usePlatform,
  useSnapshot,
  useToast,
  useVault,
} from '@arx/ui';
import {
  ExternalLink,
  Globe,
  KeyRound,
  Layers,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Wand2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { rpc } from '../shared/client.ts';
import type { PendingSave } from '../shared/messages.ts';
import { SettingsView } from './Settings.tsx';

type Tab = 'site' | 'all' | 'codes' | 'generator' | 'settings';
type Overlay =
  | { kind: 'detail'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'new'; initial?: EditableItem }
  | null;

interface ActiveTab {
  id: number;
  windowId: number;
  url: string;
}

/**
 * The tab the popup acts on: the active tab of its window, or `?tab=<id>` when popup.html is opened as a
 * page of its own (the end-to-end tests do: a headless browser has no toolbar popup).
 */
function useActiveTab(): ActiveTab | null {
  const [tab, setTab] = useState<ActiveTab | null>(null);
  useEffect(() => {
    const given = Number(new URLSearchParams(window.location.search).get('tab'));
    const found =
      Number.isInteger(given) && given > 0
        ? chrome.tabs.get(given).then(
            (t) => [t],
            () => [],
          )
        : chrome.tabs.query({ active: true, currentWindow: true });
    void found.then(([t]) => {
      if (t?.id !== undefined && t.url) setTab({ id: t.id, windowId: t.windowId, url: t.url });
    });
  }, []);
  return tab;
}

export function App() {
  const snapshot = useSnapshot();
  // Unlocked in this popup: a login typed on the page while locked is offered for saving right away.
  const sawLocked = useRef(false);
  if (snapshot.status === 'locked') sawLocked.current = true;
  if (snapshot.status === 'logged-out') return <AuthScreen serverEditable />;
  if (snapshot.status === 'locked') return <UnlockScreen />;
  return <Unlocked justUnlocked={sawLocked.current} />;
}

/** "Save this password?" for the active tab: what was submitted (or typed) there while Arx was locked. */
function SaveCard({ tabId, justUnlocked }: { tabId: number; justUnlocked: boolean }) {
  const toast = useToast();
  const [pending, setPending] = useState<PendingSave | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (justUnlocked) await rpc('tabOfferTyped', tabId).catch(() => undefined);
      const view = await rpc<PendingSave | null>('tabPending', tabId).catch(() => null);
      if (!cancelled) setPending(view && !view.locked ? view : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [tabId, justUnlocked]);

  if (!pending) return null;

  const resolve = async (action: 'save' | 'never' | 'dismiss') => {
    setBusy(true);
    try {
      await rpc('tabResolvePending', tabId, action);
      if (action === 'save') toast(pending.kind === 'update' ? 'Пароль обновлён' : 'Пароль сохранён');
      setPending(null);
    } catch (e) {
      toast(describeError(e), { error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="popup-save">
      <div className="row-title">
        {pending.kind === 'update'
          ? `Обновить пароль в «${pending.entryName ?? pending.host}»?`
          : 'Сохранить пароль в Arx?'}
      </div>
      <div className="row-sub">
        {pending.host}
        {pending.username ? ` · ${pending.username}` : ''}
      </div>
      <div className="popup-save-actions">
        <Button size="sm" variant="primary" busy={busy} onClick={() => void resolve('save')}>
          {pending.kind === 'update' ? 'Обновить' : 'Сохранить'}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void resolve('dismiss')}>
          Не сейчас
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void resolve('never')}>
          Никогда для сайта
        </Button>
      </div>
    </div>
  );
}

function Unlocked({ justUnlocked }: { justUnlocked: boolean }) {
  const snapshot = useSnapshot();
  const vault = useVault();
  const platform = usePlatform();
  const toast = useToast();
  const activeTab = useActiveTab();
  const page = activeTab ? parseWebUrl(activeTab.url) : null;
  const [tab, setTab] = useState<Tab>('site');
  const [query, setQuery] = useState('');
  const [overlay, setOverlay] = useState<Overlay>(null);

  useEffect(() => {
    vault.sync().catch(() => {});
  }, [vault]);

  const fill = async (entryId: string) => {
    if (!activeTab) return;
    try {
      const n = await rpc<number>('fill', activeTab.id, entryId);
      if (n > 0) window.close();
      else toast('На этой странице нет подходящих полей для этого логина', { error: true });
    } catch (e) {
      toast(describeError(e), { error: true });
    }
  };

  const newForPage = () =>
    setOverlay({
      kind: 'new',
      initial: page
        ? newLogin({ name: displayHost(page.href), login: { uris: [{ uri: page.origin }] } })
        : undefined,
    });

  if (overlay) {
    const entry = overlay.kind === 'new' ? undefined : snapshot.entries.find((e) => e.id === overlay.id);
    if (overlay.kind !== 'new' && !entry) {
      setOverlay(null);
      return null;
    }
    return (
      <div className="popup-page">
        {overlay.kind === 'detail' && entry ? (
          <div className="popup-scroll">
            <ItemDetail
              entry={entry}
              onBack={() => setOverlay(null)}
              onEdit={() => setOverlay({ kind: 'edit', id: entry.id })}
              onDeleted={() => setOverlay(null)}
              onOpen={(id) => setOverlay({ kind: 'detail', id })}
            />
            {isLogin(entry) && page && (
              <div className="popup-fill-bar">
                <Button variant="primary" block onClick={() => void fill(entry.id)}>
                  Заполнить на {displayHost(page.href)}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="popup-scroll">
            <h2 className="popup-title">{overlay.kind === 'new' ? 'Новая запись' : 'Изменить запись'}</h2>
            <ItemEditor
              entry={entry as VaultEntry<EditableItem> | undefined}
              initial={overlay.kind === 'new' ? overlay.initial : undefined}
              onSaved={(saved) => setOverlay({ kind: 'detail', id: saved.id })}
              onCancel={() => setOverlay(entry ? { kind: 'detail', id: entry.id } : null)}
              totpExtra={(setTotp) =>
                activeTab ? <ScanQrButton windowId={activeTab.windowId} onFound={setTotp} /> : null
              }
            />
          </div>
        )}
      </div>
    );
  }

  const tabs: { id: Tab; label: string; icon: typeof Globe }[] = [
    { id: 'site', label: 'Сайт', icon: Globe },
    { id: 'all', label: 'Все', icon: Layers },
    { id: 'codes', label: 'Коды', icon: ShieldCheck },
    { id: 'generator', label: 'Генератор', icon: Wand2 },
    { id: 'settings', label: 'Настройки', icon: Settings },
  ];

  return (
    <div className="popup-page">
      <header className="popup-head">
        <Brand />
        <span className="spacer" />
        <IconButton
          label={
            snapshot.sessionRejected
              ? 'Сессия завершена. Выйдите и войдите снова (Настройки)'
              : snapshot.syncError
                ? `Ошибка синхронизации: ${snapshot.syncError}`
                : 'Синхронизировать'
          }
          onClick={() => vault.sync().catch((e) => toast(describeError(e), { error: true }))}
        >
          <RefreshCw size={17} className={snapshot.syncing ? 'spin' : undefined} />
        </IconButton>
        <IconButton label="Открыть веб-хранилище" onClick={() => platform.openUrl(snapshot.activeUrl)}>
          <ExternalLink size={17} />
        </IconButton>
        <IconButton label="Заблокировать" onClick={() => void vault.lock()}>
          <Lock size={17} />
        </IconButton>
      </header>

      {activeTab && page && <SaveCard tabId={activeTab.id} justUnlocked={justUnlocked} />}

      {(tab === 'site' || tab === 'all' || tab === 'codes') && (
        <div className="popup-search">
          <Search size={15} className="faint" />
          <input
            className="popup-search-input"
            type="search"
            placeholder={tab === 'codes' ? 'Поиск кодов' : 'Поиск в хранилище'}
            aria-label="Поиск"
            value={query}
            // biome-ignore lint/a11y/noAutofocus: the popup is opened to find something
            autoFocus
            onChange={(e) => {
              setQuery(e.target.value);
              if (tab === 'site' && e.target.value) setTab('all');
            }}
          />
        </div>
      )}

      <div className="popup-scroll">
        {tab === 'site' && (
          <SiteView
            tabUrl={activeTab?.url ?? null}
            onOpen={(id) => setOverlay({ kind: 'detail', id })}
            onFill={fill}
            onNew={newForPage}
          />
        )}
        {tab === 'all' && (
          <AllView
            query={query}
            onOpen={(id) => setOverlay({ kind: 'detail', id })}
            onFill={page ? fill : null}
          />
        )}
        {tab === 'codes' && (
          <div className="popup-pad">
            <CodesView query={query} onOpen={(id) => setOverlay({ kind: 'detail', id })} />
          </div>
        )}
        {tab === 'generator' && (
          <div className="popup-pad">
            <GeneratorPanel />
          </div>
        )}
        {tab === 'settings' && <SettingsView />}
      </div>

      <nav className="popup-tabs" aria-label="Разделы">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`popup-tab${tab === t.id ? ' active' : ''}`}
            aria-current={tab === t.id ? 'page' : undefined}
            onClick={() => setTab(t.id)}
          >
            <t.icon size={18} />
            <span>{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

function RowActions({ entry, onFill }: { entry: VaultEntry; onFill: ((id: string) => void) | null }) {
  // A server is never filled into a page: its account and password are only copied.
  if (entry.item.type === 'server') {
    return (
      <>
        <CopyButton value={entry.item.server.username} what="Пользователь" sensitive={false} />
        <CopyButton value={entry.item.server.password} what="Пароль" />
      </>
    );
  }
  if (!isLogin(entry)) return null;
  const login = entry.item.login;
  return (
    <>
      {onFill && (
        <Button size="sm" variant="primary" onClick={() => onFill(entry.id)}>
          Заполнить
        </Button>
      )}
      <CopyButton value={login.username} what="Логин" sensitive={false} />
      <CopyButton value={login.password} what="Пароль" />
    </>
  );
}

function SiteView(props: {
  tabUrl: string | null;
  onOpen: (id: string) => void;
  onFill: (id: string) => void;
  onNew: () => void;
}) {
  const snapshot = useSnapshot();
  const [ids, setIds] = useState<string[] | null>(null);
  const page = props.tabUrl ? parseWebUrl(props.tabUrl) : null;
  const { tabUrl } = props;

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-ask the worker whenever the vault changes
  useEffect(() => {
    if (!tabUrl || !parseWebUrl(tabUrl)) {
      setIds([]);
      return;
    }
    let cancelled = false;
    void rpc<string[]>('tabMatches', tabUrl).then((r) => !cancelled && setIds(r));
    return () => {
      cancelled = true;
    };
  }, [tabUrl, snapshot.entries]);

  if (!page) {
    return (
      <div className="empty">
        <Globe size={34} />
        <h3>Здесь нечего заполнять</h3>
        <p>Откройте сайт, чтобы увидеть его логины. Поиск выше ищет по всему хранилищу.</p>
      </div>
    );
  }
  const host = displayHost(page.href);
  const entries = (ids ?? []).flatMap((id) => snapshot.entries.find((e) => e.id === id) ?? []);
  return (
    <div>
      <div className="list-heading row-flex">
        <span className="grow ellipsis">{host}</span>
      </div>
      {ids !== null && entries.length === 0 ? (
        <div className="empty">
          <KeyRound size={34} />
          <h3>Нет логинов для {host}</h3>
          <p>Войдите на сайте — Arx предложит сохранить пароль. Или добавьте его сейчас.</p>
          <Button variant="primary" icon={<Plus size={16} />} onClick={props.onNew}>
            Добавить логин
          </Button>
        </div>
      ) : (
        <>
          <div className="list">
            {entries.map((e) => (
              <ItemRow
                key={e.id}
                entry={e}
                onSelect={() => props.onOpen(e.id)}
                actions={<RowActions entry={e} onFill={props.onFill} />}
              />
            ))}
          </div>
          <div className="popup-pad">
            <Button variant="ghost" size="sm" icon={<Plus size={15} />} onClick={props.onNew}>
              Добавить ещё логин для {host}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function AllView(props: {
  query: string;
  onOpen: (id: string) => void;
  onFill: ((id: string) => void) | null;
}) {
  const snapshot = useSnapshot();
  const entries = useMemo(
    () => searchEntries(snapshot.entries, props.query),
    [snapshot.entries, props.query],
  );
  if (entries.length === 0) {
    return (
      <div className="empty">
        <Search size={34} />
        <h3>{props.query ? 'Ничего не найдено' : 'Хранилище пусто'}</h3>
      </div>
    );
  }
  return (
    <div className="list">
      {entries.slice(0, 300).map((e) => (
        <ItemRow
          key={e.id}
          entry={e}
          onSelect={() => props.onOpen(e.id)}
          actions={<RowActions entry={e} onFill={props.onFill} />}
        />
      ))}
    </div>
  );
}

/** Reads a 2FA QR code shown on the current page (sites show one when you enable 2FA). */
function ScanQrButton({ windowId, onFound }: { windowId: number; onFound: (value: string) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant="ghost"
      busy={busy}
      icon={<QrCode size={15} />}
      onClick={async () => {
        setBusy(true);
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
          const text = await decodeQrFromImage(await (await fetch(dataUrl)).blob());
          if (!text) throw new Error('На видимой части страницы нет QR-кода');
          parseTotp(text);
          onFound(text);
          toast('Секрет 2FA считан с QR-кода');
        } catch (e) {
          toast(describeError(e), { error: true });
        } finally {
          setBusy(false);
        }
      }}
    >
      QR со страницы
    </Button>
  );
}
