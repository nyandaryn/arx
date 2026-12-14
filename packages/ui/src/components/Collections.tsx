import { allPasskeys, displayHost, entriesWithTotp, type VaultEntry } from '@arx/core';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { useSnapshot } from '../context.tsx';
import { CountdownRing, formatCode, ItemAvatar, useTotp } from './items.tsx';
import { useCopy } from './primitives.tsx';

function CodeCard({ entry, totp, onOpen }: { entry: VaultEntry; totp: string; onOpen: () => void }) {
  const state = useTotp(totp);
  const copy = useCopy();
  const login = entry.item.type === 'login' ? entry.item.login : null;
  return (
    <div className="code-card">
      <button type="button" className="plain-btn row-flex" onClick={onOpen} title="Открыть запись">
        <ItemAvatar entry={entry} size="sm" />
        <span className="grow">
          <div className="row-title">{entry.item.name}</div>
          <div className="row-sub">
            {login?.username || (login?.uris[0] ? displayHost(login.uris[0].uri) : '')}
          </div>
        </span>
      </button>
      <button
        type="button"
        className="plain-btn row-flex"
        title="Копировать код"
        onClick={() => state && copy(state.code, 'Код 2FA')}
      >
        {state ? (
          <>
            <span className={`totp-code grow${state.remaining <= 5 ? ' expiring' : ''}`}>
              {formatCode(state.code)}
            </span>
            <CountdownRing remaining={state.remaining} period={state.period} />
          </>
        ) : (
          <span className="danger-text small">Некорректный секрет</span>
        )}
      </button>
    </div>
  );
}

/** Every 2FA code of the vault on one screen; a click copies the current code. */
export function CodesView(props: { query: string; onOpen: (id: string) => void }) {
  const snapshot = useSnapshot();
  const q = props.query.trim().toLowerCase();
  const entries = entriesWithTotp(snapshot.entries).filter(
    (e) => !q || e.item.name.toLowerCase().includes(q) || e.item.login.username.toLowerCase().includes(q),
  );
  if (entries.length === 0) {
    return (
      <div className="empty">
        <ShieldCheck size={36} />
        <h3>{q ? 'Ничего не найдено' : 'Пока нет кодов 2FA'}</h3>
        {!q && <p>Добавьте секрет 2FA в запись логина — здесь появятся живые коды.</p>}
      </div>
    );
  }
  return (
    <div className="codes-grid">
      {entries.map((e) => (
        <CodeCard key={e.id} entry={e} totp={e.item.login.totp} onOpen={() => props.onOpen(e.id)} />
      ))}
    </div>
  );
}

export function PasskeysView(props: { query: string; onOpen: (id: string) => void }) {
  const snapshot = useSnapshot();
  const q = props.query.trim().toLowerCase();
  const refs = allPasskeys(snapshot.entries).filter(
    (r) =>
      !q ||
      r.passkey.rpId.includes(q) ||
      r.passkey.userName.toLowerCase().includes(q) ||
      r.itemName.toLowerCase().includes(q),
  );
  if (refs.length === 0) {
    return (
      <div className="empty">
        <KeyRound size={36} />
        <h3>{q ? 'Ничего не найдено' : 'Пока нет passkeys'}</h3>
        {!q && (
          <p>
            Создайте passkey на сайте при установленном расширении Arx — он сохранится здесь и будет доступен
            везде.
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="list">
      {refs.map((r) => (
        <button
          type="button"
          className="row"
          key={r.passkey.credentialId}
          onClick={() => props.onOpen(r.entryId)}
        >
          <span className="avatar" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
            <KeyRound size={16} />
          </span>
          <span className="grow">
            <div className="row-title">{r.passkey.rpId}</div>
            <div className="row-sub">
              {r.passkey.userName || r.passkey.userDisplayName || 'без имени'} · {r.itemName}
            </div>
          </span>
          <span className="faint small">{new Date(r.passkey.createdAt).toLocaleDateString('ru-RU')}</span>
        </button>
      ))}
    </div>
  );
}
