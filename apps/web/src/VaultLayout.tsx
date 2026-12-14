import {
  type EditableItem,
  type FolderItem,
  isFolder,
  isLogin,
  matchesQuery,
  newFolder,
  newLogin,
  newServer,
  newSshKey,
  type VaultEntry,
} from '@arx/core';
import {
  Brand,
  Button,
  CodesView,
  ConfirmDialog,
  describeError,
  ExportPanel,
  Field,
  GeneratorPanel,
  IconButton,
  ImportPanel,
  ItemDetail,
  ItemEditor,
  ItemRow,
  Modal,
  PasskeysView,
  SecurityPanel,
  TextInput,
  useAction,
  useSnapshot,
  useToast,
  useVault,
} from '@arx/ui';
import {
  AlertTriangle,
  Download,
  FolderClosed,
  FolderPlus,
  KeyRound,
  Layers,
  Lock,
  LogIn,
  Menu,
  Pencil,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  SquareTerminal,
  Star,
  StickyNote,
  Trash2,
  Upload,
  UserRound,
  Wand2,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { AUTOLOCK_CHOICES, setAutoLockMinutes, useAutoLockMinutes } from './autolock.ts';
import { ExtensionPage } from './ExtensionPage.tsx';
import { type Route, useRoute, type View } from './route.ts';

const LIST_VIEWS = new Set<View>([
  'all',
  'favorites',
  'logins',
  'notes',
  'ssh',
  'servers',
  'trash',
  'folder',
]);

const TITLES: Record<View, string> = {
  all: 'Все записи',
  favorites: 'Избранное',
  logins: 'Логины',
  notes: 'Заметки',
  ssh: 'SSH-ключи',
  servers: 'Серверы',
  codes: 'Коды 2FA',
  passkeys: 'Passkeys',
  trash: 'Корзина',
  folder: 'Папка',
  import: 'Импорт',
  export: 'Экспорт',
  settings: 'Настройки',
  generator: 'Генератор паролей',
  extension: 'Расширение',
};

function filterFor(route: Route) {
  return (e: VaultEntry): boolean => {
    if (e.item.type === 'folder') return false;
    if (route.view === 'trash') return !!e.item.trashedAt;
    if (e.item.trashedAt) return false;
    switch (route.view) {
      case 'favorites':
        return e.item.favorite;
      case 'logins':
        return e.item.type === 'login';
      case 'notes':
        return e.item.type === 'note';
      case 'ssh':
        return e.item.type === 'ssh';
      case 'servers':
        return e.item.type === 'server';
      case 'folder':
        return e.item.folderId === route.folderId;
      default:
        return true;
    }
  };
}

export function VaultLayout() {
  const snapshot = useSnapshot();
  const [route, navigate] = useRoute();
  const [query, setQuery] = useState('');
  const [drawer, setDrawer] = useState(false);
  const [folderDialog, setFolderDialog] = useState<{ entry?: VaultEntry<FolderItem> } | null>(null);
  const [loginAgain, setLoginAgain] = useState(false);
  const vault = useVault();
  const searchRef = useRef<HTMLInputElement>(null);

  const folders = useMemo(() => snapshot.entries.filter(isFolder), [snapshot.entries]);
  const live = useMemo(
    () => snapshot.entries.filter((e) => e.item.type !== 'folder' && !e.item.trashedAt),
    [snapshot.entries],
  );
  const counts = useMemo(
    () => ({
      all: live.length,
      favorites: live.filter((e) => e.item.type !== 'folder' && e.item.favorite).length,
      logins: live.filter((e) => e.item.type === 'login').length,
      notes: live.filter((e) => e.item.type === 'note').length,
      ssh: live.filter((e) => e.item.type === 'ssh').length,
      servers: live.filter((e) => e.item.type === 'server').length,
      codes: live.filter((e) => isLogin(e) && e.item.login.totp).length,
      passkeys: live.reduce((n, e) => n + (isLogin(e) ? e.item.login.passkeys.length : 0), 0),
      trash: snapshot.entries.filter((e) => e.item.type !== 'folder' && e.item.trashedAt).length,
    }),
    [live, snapshot.entries],
  );

  const list = useMemo(() => {
    const inView = filterFor(route);
    return snapshot.entries.filter((e) => inView(e) && matchesQuery(e, query));
  }, [snapshot.entries, route, query]);

  // "/" or Ctrl+K focuses the search field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if ((e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (view: View, extra: Partial<Route> = {}) => {
    setDrawer(false);
    setQuery('');
    navigate({ view, ...extra });
  };

  /** Opens an item another one refers to (a server's SSH key, a key's servers) in its own section. */
  const openItem = (id: string) => {
    const target = snapshot.entries.find((e) => e.id === id);
    if (!target || target.item.type === 'folder') return;
    const { type, trashedAt } = target.item;
    go(trashedAt ? 'trash' : type === 'ssh' ? 'ssh' : type === 'server' ? 'servers' : 'all', { itemId: id });
  };

  const selected = route.itemId ? snapshot.entries.find((e) => e.id === route.itemId) : undefined;
  const isList = LIST_VIEWS.has(route.view);
  const folderName =
    route.view === 'folder' ? folders.find((f) => f.id === route.folderId)?.item.name : undefined;
  const title = folderName ?? TITLES[route.view];
  const detailOpen = isList && (route.mode === 'new' || !!selected);

  const nav = (view: View, icon: ReactNode, count?: number) => (
    <button
      type="button"
      className={`nav-item${route.view === view ? ' active' : ''}`}
      onClick={() => go(view)}
    >
      {icon}
      <span className="grow">{TITLES[view]}</span>
      {count !== undefined && count > 0 && <span className="nav-count">{count}</span>}
    </button>
  );

  return (
    <div className={`shell${drawer ? ' drawer-open' : ''}${detailOpen ? ' detail-open' : ''}`}>
      <aside className="sidebar">
        <div className="sidebar-head">
          <Brand />
        </div>
        <nav className="nav">
          {nav('all', <Layers size={17} />, counts.all)}
          {nav('favorites', <Star size={17} />, counts.favorites)}
          {nav('logins', <UserRound size={17} />, counts.logins)}
          {nav('notes', <StickyNote size={17} />, counts.notes)}
          {nav('ssh', <SquareTerminal size={17} />, counts.ssh)}
          {nav('servers', <Server size={17} />, counts.servers)}
          {nav('codes', <ShieldCheck size={17} />, counts.codes)}
          {nav('passkeys', <KeyRound size={17} />, counts.passkeys)}

          <div className="nav-section">
            <span className="grow">Папки</span>
            <IconButton label="Новая папка" small onClick={() => setFolderDialog({})}>
              <FolderPlus size={15} />
            </IconButton>
          </div>
          {folders.map((f) => (
            <div
              key={f.id}
              className={`nav-item folder${route.view === 'folder' && route.folderId === f.id ? ' active' : ''}`}
            >
              <button
                type="button"
                className="plain-btn row-flex grow"
                onClick={() => go('folder', { folderId: f.id })}
              >
                <FolderClosed size={17} />
                <span className="grow ellipsis">{f.item.name}</span>
              </button>
              <IconButton
                label="Изменить папку"
                small
                className="nav-edit"
                onClick={() => setFolderDialog({ entry: f })}
              >
                <Pencil size={13} />
              </IconButton>
            </div>
          ))}
          {folders.length === 0 && <div className="nav-empty">Нет папок</div>}

          <div className="nav-section">Инструменты</div>
          {nav('generator', <Wand2 size={17} />)}
          {nav('import', <Upload size={17} />)}
          {nav('export', <Download size={17} />)}
          {nav('trash', <Trash2 size={17} />, counts.trash)}
          {nav('extension', <Puzzle size={17} />)}
          {nav('settings', <Settings size={17} />)}
        </nav>
        <SidebarFooter onLoginAgain={() => setLoginAgain(true)} />
      </aside>
      <button type="button" className="scrim" aria-label="Закрыть меню" onClick={() => setDrawer(false)} />

      <main className="main">
        {isList || route.view === 'codes' || route.view === 'passkeys' ? (
          <section className="list-pane">
            <header className="pane-head">
              <IconButton label="Меню" className="mobile-only" onClick={() => setDrawer(true)}>
                <Menu size={19} />
              </IconButton>
              <h1 className="grow ellipsis">{title}</h1>
              {isList && route.view !== 'trash' && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus size={15} />}
                  onClick={() => navigate({ ...route, itemId: undefined, mode: 'new' })}
                >
                  Новая
                </Button>
              )}
            </header>
            <div className="search">
              <Search size={16} />
              <input
                ref={searchRef}
                className="search-input"
                placeholder="Поиск  ( / )"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Поиск"
              />
            </div>
            <div className="list-scroll">
              {route.view === 'codes' ? (
                <div className="pad">
                  <CodesView query={query} onOpen={(id) => navigate({ view: 'all', itemId: id })} />
                </div>
              ) : route.view === 'passkeys' ? (
                <PasskeysView query={query} onOpen={(id) => navigate({ view: 'all', itemId: id })} />
              ) : list.length === 0 ? (
                <EmptyList
                  view={route.view}
                  searching={!!query.trim()}
                  onNew={() => navigate({ ...route, mode: 'new' })}
                />
              ) : (
                <div className="list">
                  {list.map((e) => (
                    <ItemRow
                      key={e.id}
                      entry={e}
                      active={e.id === route.itemId}
                      onSelect={() => navigate({ ...route, itemId: e.id, mode: undefined })}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        ) : (
          <section className="page-pane">
            <header className="pane-head">
              <IconButton label="Меню" className="mobile-only" onClick={() => setDrawer(true)}>
                <Menu size={19} />
              </IconButton>
              <h1 className="grow">{title}</h1>
            </header>
            <div className="page-body">
              {route.view === 'import' && <ImportPanel />}
              {route.view === 'export' && <ExportPanel />}
              {route.view === 'generator' && <GeneratorPanel />}
              {route.view === 'settings' && <SettingsPage />}
              {route.view === 'extension' && <ExtensionPage />}
            </div>
          </section>
        )}

        {isList && (
          <section className="detail-pane">
            {route.mode === 'new' ? (
              <div className="detail-inner">
                <h2 className="detail-title">Новая запись</h2>
                <ItemEditor
                  initial={(route.view === 'ssh'
                    ? newSshKey
                    : route.view === 'servers'
                      ? newServer
                      : newLogin)({
                    folderId: route.view === 'folder' ? (route.folderId ?? null) : null,
                    favorite: route.view === 'favorites',
                  })}
                  onSaved={(e) => navigate({ ...route, itemId: e.id, mode: undefined }, { replace: true })}
                  onCancel={() => navigate({ ...route, mode: undefined })}
                />
              </div>
            ) : selected && route.mode === 'edit' && selected.item.type !== 'folder' ? (
              <div className="detail-inner">
                <h2 className="detail-title">Изменить запись</h2>
                <ItemEditor
                  key={selected.id}
                  entry={selected as VaultEntry<EditableItem>}
                  onSaved={() => navigate({ ...route, mode: undefined }, { replace: true })}
                  onCancel={() => navigate({ ...route, mode: undefined })}
                />
              </div>
            ) : selected ? (
              <div className="detail-inner">
                <ItemDetail
                  key={selected.id}
                  entry={selected}
                  onEdit={() => navigate({ ...route, mode: 'edit' })}
                  onBack={() => navigate({ ...route, itemId: undefined })}
                  onDeleted={() => navigate({ ...route, itemId: undefined }, { replace: true })}
                  onOpen={openItem}
                />
              </div>
            ) : (
              <div className="empty detail-empty">
                <Layers size={40} />
                <h3>Выберите запись</h3>
                <p>
                  {counts.all} записей · {counts.codes} с 2FA · {counts.passkeys} passkeys
                </p>
              </div>
            )}
          </section>
        )}
      </main>

      {folderDialog && (
        <FolderDialog
          entry={folderDialog.entry}
          onClose={() => setFolderDialog(null)}
          onDeleted={() => go('all')}
        />
      )}
      {loginAgain && (
        <ConfirmDialog
          title="Войти снова?"
          confirmLabel="Войти снова"
          onClose={() => setLoginAgain(false)}
          onConfirm={() => vault.logout()}
        >
          Сервер больше не принимает сессию этого браузера. Сохранённая здесь копия хранилища будет удалена и
          загрузится заново после входа. Если другой сервер кластера сейчас недоступен, на нём могли остаться
          изменения, которых нет на этом: сначала дождитесь его или сделайте экспорт.
        </ConfirmDialog>
      )}
    </div>
  );
}

function EmptyList({ view, searching, onNew }: { view: View; searching: boolean; onNew: () => void }) {
  if (searching) {
    return (
      <div className="empty">
        <Search size={32} />
        <h3>Ничего не найдено</h3>
      </div>
    );
  }
  if (view === 'trash') {
    return (
      <div className="empty">
        <Trash2 size={32} />
        <h3>Корзина пуста</h3>
      </div>
    );
  }
  if (view === 'ssh') {
    return (
      <div className="empty">
        <SquareTerminal size={32} />
        <h3>SSH-ключей пока нет</h3>
        <p>Создайте новый ключ или добавьте существующий.</p>
        <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={onNew}>
          Новый ключ
        </Button>
      </div>
    );
  }
  if (view === 'servers') {
    return (
      <div className="empty">
        <Server size={32} />
        <h3>Серверов пока нет</h3>
        <p>Сохраните адрес, пользователя и пароль сервера и привяжите SSH-ключ, которым на него входят.</p>
        <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={onNew}>
          Новый сервер
        </Button>
      </div>
    );
  }
  return (
    <div className="empty">
      <Layers size={32} />
      <h3>Здесь пока пусто</h3>
      <p>Добавьте запись вручную или импортируйте пароли из Chrome.</p>
      <div className="row-flex">
        <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={onNew}>
          Новая запись
        </Button>
        <Button size="sm" icon={<Upload size={14} />} onClick={() => window.location.assign('#/import')}>
          Импорт
        </Button>
      </div>
    </div>
  );
}

function SidebarFooter({ onLoginAgain }: { onLoginAgain: () => void }) {
  const snapshot = useSnapshot();
  const vault = useVault();
  const toast = useToast();
  const syncedAt = snapshot.lastSyncAt
    ? new Date(snapshot.lastSyncAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : null;
  const sync = async () => {
    try {
      await vault.sync();
    } catch (e) {
      toast(describeError(e), { error: true });
    }
  };
  return (
    <div className="sidebar-foot">
      <div className="row-flex small">
        {snapshot.sessionRejected ? (
          // The server answered: the session is over there, and only signing in again helps.
          <span
            className="danger-text row-flex grow"
            title="Сервер больше не принимает сессию этого браузера. Записи показаны из сохранённой копии"
          >
            <AlertTriangle size={14} /> Сессия завершена
          </span>
        ) : snapshot.syncError ? (
          <span className="danger-text row-flex grow" title={snapshot.syncError}>
            <AlertTriangle size={14} /> Нет связи с сервером
          </span>
        ) : (
          <span
            className="faint grow"
            title={
              snapshot.activeUrl === snapshot.serverUrl
                ? undefined
                : `${snapshot.serverUrl} недоступен, работает ${snapshot.activeUrl}`
            }
          >
            {snapshot.syncing
              ? 'Синхронизация…'
              : snapshot.activeUrl !== snapshot.serverUrl
                ? 'Работает запасной сервер'
                : syncedAt
                  ? `Синхронизировано в ${syncedAt}`
                  : ''}
          </span>
        )}
        <IconButton label="Синхронизировать" small onClick={() => void sync()} disabled={snapshot.syncing}>
          <RefreshCw size={14} className={snapshot.syncing ? 'spin' : undefined} />
        </IconButton>
      </div>
      {snapshot.sessionRejected && (
        <Button variant="primary" size="sm" block icon={<LogIn size={14} />} onClick={onLoginAgain}>
          Войти снова
        </Button>
      )}
      <div className="row-flex">
        <span className="ellipsis grow small muted" title={snapshot.email}>
          {snapshot.email}
        </span>
        <Button size="sm" icon={<Lock size={14} />} onClick={() => void vault.lock()}>
          Заблокировать
        </Button>
      </div>
    </div>
  );
}

function SettingsPage() {
  const minutes = useAutoLockMinutes();
  return (
    <div className="stack-lg">
      <div className="section">
        <div className="section-title">Этот браузер</div>
        <div className="kv">
          <div className="kv-body">
            <div className="kv-value">Автоблокировка</div>
            <div className="kv-label">Заблокировать хранилище после бездействия на этой вкладке</div>
          </div>
          <select
            className="select"
            style={{ width: 'auto' }}
            value={minutes}
            onChange={(e) => setAutoLockMinutes(Number(e.target.value))}
            aria-label="Время до автоблокировки"
          >
            {AUTOLOCK_CHOICES.map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m} мин` : `${m / 60} ч`}
              </option>
            ))}
          </select>
        </div>
      </div>
      <SecurityPanel />
    </div>
  );
}

function FolderDialog(props: { entry?: VaultEntry<FolderItem>; onClose: () => void; onDeleted: () => void }) {
  const vault = useVault();
  const snapshot = useSnapshot();
  const toast = useToast();
  const [name, setName] = useState(props.entry?.item.name ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const save = useAction(async () => {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Укажите название');
    if (props.entry) await vault.save({ ...props.entry.item, name: trimmed }, props.entry.id);
    else await vault.save(newFolder(trimmed));
    props.onClose();
  });

  if (confirmDelete && props.entry) {
    const entry = props.entry;
    return (
      <ConfirmDialog
        title={`Удалить папку «${entry.item.name}»?`}
        confirmLabel="Удалить папку"
        danger
        onClose={props.onClose}
        onConfirm={async () => {
          for (const e of snapshot.entries) {
            if (e.item.type !== 'folder' && e.item.folderId === entry.id)
              await vault.save({ ...e.item, folderId: null }, e.id);
          }
          await vault.remove(entry.id);
          toast('Папка удалена');
          props.onDeleted();
        }}
      >
        Записи из папки останутся в хранилище без папки.
      </ConfirmDialog>
    );
  }

  return (
    <Modal
      title={props.entry ? 'Папка' : 'Новая папка'}
      onClose={props.onClose}
      footer={
        <>
          {props.entry && (
            <Button
              variant="ghost"
              className="danger-text"
              icon={<Trash2 size={14} />}
              onClick={() => setConfirmDelete(true)}
            >
              Удалить
            </Button>
          )}
          <span className="spacer" />
          <Button onClick={props.onClose}>Отмена</Button>
          <Button variant="primary" busy={save.busy} onClick={() => void save.run()}>
            Сохранить
          </Button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save.run();
        }}
      >
        <Field label="Название" error={save.error ? describeError(save.error) : undefined}>
          <TextInput value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={200} />
        </Field>
      </form>
    </Modal>
  );
}
