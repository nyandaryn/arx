/**
 * Passkey prompt window: the user decides whether Arx creates or uses a passkey for a site. Opened by the
 * worker for one request (`?id=`); the worker closes it once the request is answered.
 */
import { displayHost, isLogin, type LoginItem, matchesQuery, type VaultEntry } from '@arx/core';
import {
  ArxProvider,
  Brand,
  Button,
  ErrorAlert,
  Field,
  PasswordInput,
  ToastProvider,
  useAction,
  useSnapshot,
  useVault,
} from '@arx/ui';
import { Fingerprint, KeyRound, Plus, Search, UserRound } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@arx/ui/styles.css';
import '../shared/extension.css';
import { extensionPlatform, RemoteVault, rpc } from '../shared/client.ts';
import type { PasskeyDecision, PasskeyPromptInfo } from '../shared/messages.ts';

const requestId = new URLSearchParams(window.location.search).get('id') ?? '';

function decide(decision: PasskeyDecision): Promise<void> {
  return rpc<void>('passkeyResolve', requestId, decision);
}

function Prompt() {
  const snapshot = useSnapshot();
  const [info, setInfo] = useState<PasskeyPromptInfo | null | undefined>(undefined);

  const load = useCallback(() => {
    void rpc<PasskeyPromptInfo | null>('passkeyInfo', requestId).then(setInfo, () => setInfo(null));
  }, []);

  // Re-read after unlocking: the choices depend on the vault.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload on status change
  useEffect(load, [snapshot.status, load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void decide({ action: 'cancel' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    document.title = info?.kind === 'create' ? 'Arx — сохранить passkey' : 'Arx — вход с passkey';
  }, [info?.kind]);

  if (info === undefined) return null;
  if (info === null) {
    return (
      <div className="prompt-page">
        <Brand />
        <div className="alert alert-info">Запрос уже завершён или отменён сайтом.</div>
        <div className="prompt-foot">
          <Button onClick={() => window.close()}>Закрыть</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="prompt-page">
      <Brand />
      <div className="prompt-site">
        <div className="prompt-site-icon">
          <Fingerprint size={22} />
        </div>
        <div className="grow">
          <div className="row-title">{info.kind === 'create' ? 'Сохранить passkey' : 'Войти с passkey'}</div>
          <div className="row-sub">
            {info.rpName && info.rpName !== info.rpId ? `${info.rpName} · ` : ''}
            {info.rpId}
          </div>
        </div>
      </div>
      {snapshot.status === 'logged-out' ? (
        <LoggedOut />
      ) : info.locked ? (
        <Unlock />
      ) : info.kind === 'create' ? (
        <Create info={info} />
      ) : (
        <Get info={info} />
      )}
    </div>
  );
}

function OtherDeviceButtons({ busy }: { busy: boolean }) {
  return (
    <>
      <Button disabled={busy} onClick={() => void decide({ action: 'fallback' })}>
        Другое устройство или ключ
      </Button>
      <Button variant="ghost" disabled={busy} onClick={() => void decide({ action: 'cancel' })}>
        Отмена
      </Button>
    </>
  );
}

function LoggedOut() {
  return (
    <>
      <div className="alert alert-info">Войдите в Arx в меню расширения, чтобы пользоваться passkeys.</div>
      <div className="prompt-foot">
        <OtherDeviceButtons busy={false} />
      </div>
    </>
  );
}

function Unlock() {
  const vault = useVault();
  const [password, setPassword] = useState('');
  const unlock = useAction(() => vault.unlock(password));
  return (
    <form
      className="stack prompt-body"
      onSubmit={(e) => {
        e.preventDefault();
        void unlock.run();
      }}
    >
      <Field label="Мастер-пароль" hint="Хранилище заблокировано.">
        <PasswordInput value={password} onChange={setPassword} autoFocus />
      </Field>
      <ErrorAlert error={unlock.error} />
      <div className="prompt-foot">
        <Button type="submit" variant="primary" busy={unlock.busy} disabled={!password}>
          Разблокировать
        </Button>
        <OtherDeviceButtons busy={unlock.busy} />
      </div>
    </form>
  );
}

function Choice(props: {
  checked: boolean;
  onSelect: () => void;
  icon: ReactNode;
  title: string;
  sub?: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: styled radio card
    <button
      type="button"
      role="radio"
      aria-checked={props.checked}
      className="prompt-choice"
      onClick={props.onSelect}
    >
      {props.icon}
      <span className="grow">
        <div className="row-title">{props.title}</div>
        {props.sub && <div className="row-sub">{props.sub}</div>}
      </span>
    </button>
  );
}

interface Target {
  entryId: string;
  name: string;
  sub: string;
}

function targetOf(e: VaultEntry<LoginItem>): Target {
  const uri = e.item.login.uris[0]?.uri;
  return {
    entryId: e.id,
    name: e.item.name,
    sub: [e.item.login.username, uri ? displayHost(uri) : ''].filter(Boolean).join(' · '),
  };
}

const SEARCH_LIMIT = 50;

/**
 * Where the new passkey goes. Without a query: the site's own logins (the worker picks them by host, not by
 * registrable domain). With a query: any login in the vault, for a site saved under another address.
 */
function useTargets(info: PasskeyPromptInfo, query: string, chosen: string | null) {
  const snapshot = useSnapshot();
  const logins = useMemo(
    () =>
      new Map(
        snapshot.entries
          .filter((e): e is VaultEntry<LoginItem> => isLogin(e) && !e.item.trashedAt)
          .map((e) => [e.id, e]),
      ),
    [snapshot.entries],
  );
  const found = useMemo(() => {
    const q = query.trim();
    if (!q) return null;
    return [...logins.values()]
      .filter((e) => matchesQuery(e, q))
      .sort((a, b) => a.item.name.localeCompare(b.item.name))
      .slice(0, SEARCH_LIMIT)
      .map(targetOf);
  }, [logins, query]);
  const shown = useMemo(() => {
    let list: Target[] =
      found ??
      info.candidates.map((c) => {
        const e = logins.get(c.entryId);
        return e ? targetOf(e) : { entryId: c.entryId, name: c.name, sub: c.userName };
      });
    // The chosen login stays visible after the query changes.
    const picked = chosen ? logins.get(chosen) : undefined;
    if (picked && !list.some((t) => t.entryId === picked.id)) list = [targetOf(picked), ...list];
    return list;
  }, [found, logins, info.candidates, chosen]);
  return { shown, searchable: logins.size > 0, nothingFound: found?.length === 0 };
}

function Create({ info }: { info: PasskeyPromptInfo }) {
  const [target, setTarget] = useState<string | null>(info.suggestedEntryId);
  const [query, setQuery] = useState('');
  const { shown, searchable, nothingFound } = useTargets(info, query, target);
  const save = useAction(() => decide({ action: 'save', entryId: target }));

  if (info.excluded) {
    return (
      <>
        <div className="alert alert-warning">
          Passkey для этого аккаунта на {info.rpId} уже есть в Arx. Пользуйтесь им для входа.
        </div>
        <div className="prompt-foot">
          {/* The site gets InvalidStateError, as with any authenticator that already holds the account. */}
          <Button variant="primary" onClick={() => void decide({ action: 'save', entryId: null })}>
            Понятно
          </Button>
          <OtherDeviceButtons busy={false} />
        </div>
      </>
    );
  }

  return (
    <form
      className="stack prompt-body"
      onSubmit={(e) => {
        e.preventDefault();
        void save.run();
      }}
    >
      <div className="muted">
        Аккаунт <b>{info.userName || 'без имени'}</b>. Passkey зашифруется и синхронизируется с вашими
        устройствами.
      </div>
      {searchable && (
        <div className="popup-search prompt-search">
          <Search size={15} className="faint" />
          <input
            className="popup-search-input"
            type="search"
            placeholder="Найти запись, чтобы добавить в неё"
            aria-label="Поиск записи"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            // Enter in the search box must not submit the form (and save the passkey).
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault();
            }}
          />
        </div>
      )}
      <div className="prompt-choices" role="radiogroup" aria-label="Куда сохранить">
        <Choice
          checked={target === null}
          onSelect={() => setTarget(null)}
          icon={<Plus size={18} />}
          title="Новая запись"
          sub={info.rpName || info.rpId}
        />
        {shown.map((t) => (
          <Choice
            key={t.entryId}
            checked={target === t.entryId}
            onSelect={() => setTarget(t.entryId)}
            icon={<KeyRound size={18} />}
            title={`Добавить в «${t.name}»`}
            sub={t.sub}
          />
        ))}
        {nothingFound && <div className="muted prompt-empty">Ничего не найдено</div>}
      </div>
      <ErrorAlert error={save.error} />
      <div className="prompt-foot">
        <Button type="submit" variant="primary" busy={save.busy}>
          Сохранить passkey
        </Button>
        <OtherDeviceButtons busy={save.busy} />
      </div>
    </form>
  );
}

function Get({ info }: { info: PasskeyPromptInfo }) {
  const [selected, setSelected] = useState(info.candidates[0]?.credentialId ?? '');
  const use = useAction(() => decide({ action: 'use', credentialId: selected }));

  if (info.candidates.length === 0) {
    return (
      <>
        <div className="alert alert-info">В Arx нет passkey для {info.rpId}.</div>
        <div className="prompt-foot">
          <OtherDeviceButtons busy={false} />
        </div>
      </>
    );
  }

  return (
    <form
      className="stack prompt-body"
      onSubmit={(e) => {
        e.preventDefault();
        void use.run();
      }}
    >
      <div className="prompt-choices" role="radiogroup" aria-label="Passkey">
        {info.candidates.map((c) => (
          <Choice
            key={c.credentialId}
            checked={selected === c.credentialId}
            onSelect={() => setSelected(c.credentialId ?? '')}
            icon={<UserRound size={18} />}
            title={c.userName || c.name}
            sub={c.userName ? c.name : undefined}
          />
        ))}
      </div>
      <ErrorAlert error={use.error} />
      <div className="prompt-foot">
        <Button type="submit" variant="primary" busy={use.busy} disabled={!selected} autoFocus>
          Войти
        </Button>
        <OtherDeviceButtons busy={use.busy} />
      </div>
    </form>
  );
}

async function start() {
  const vault = new RemoteVault();
  await vault.ready;
  const root = document.getElementById('root');
  if (!root) throw new Error('#root missing');
  createRoot(root).render(
    <ArxProvider vault={vault} platform={extensionPlatform}>
      <ToastProvider>
        <Prompt />
      </ToastProvider>
    </ArxProvider>,
  );
}

void start();
