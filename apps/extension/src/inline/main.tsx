/**
 * Inline menu under a login field, framed by the content script. Web-accessible: it sees names and user
 * names of the logins that match its host frame, and can only ask the worker to fill that frame.
 */
import { Lock, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@arx/ui/styles.css';
import '../shared/extension.css';
import { connectVault, rpc } from '../shared/client.ts';
import { Mark } from '../shared/mark.tsx';
import type { InlineState } from '../shared/messages.ts';

/** Registered by the content script that opened this menu; without it the worker ignores us. */
const nonce = window.location.hash.slice(1);

function hue(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  return h;
}

function Menu() {
  const [state, setState] = useState<InlineState | null>(null);
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    void rpc<InlineState>('inlineState', nonce).then(setState, () => setState(null));
  }, []);

  useEffect(() => {
    load();
    return connectVault(load);
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void rpc('inlineClose', nonce);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>('.inline-row') ?? [])];
        const i = rows.indexOf(document.activeElement as HTMLButtonElement);
        const next = rows[(i + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length];
        next?.focus();
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!state) return null;

  return (
    <div className="inline">
      <div className="inline-head">
        <Mark size={20} />
        <span className="grow">Arx</span>
        <button
          type="button"
          className="icon-btn sm"
          aria-label="Закрыть"
          title="Закрыть"
          onClick={() => void rpc('inlineClose', nonce)}
        >
          <X size={15} />
        </button>
      </div>
      {state.status !== 'unlocked' ? (
        <div className="inline-msg">
          <Lock size={18} className="faint" />
          <span className="grow small muted">
            {state.status === 'locked' ? 'Arx заблокирован' : 'Войдите в Arx'}
          </span>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void rpc('openPopup')}>
            Открыть
          </button>
        </div>
      ) : state.entries.length === 0 ? (
        <div className="inline-msg small muted">Нет сохранённых логинов для этого сайта</div>
      ) : (
        <div className="inline-list" ref={list}>
          {state.entries.map((e) => (
            <button
              key={e.id}
              type="button"
              className="inline-row"
              onClick={() => void rpc('inlineFill', nonce, e.id)}
              title="Заполнить"
            >
              <span className="avatar" style={{ background: `hsl(${hue(e.name)} 55% 46%)`, color: '#fff' }}>
                {(e.name || '?').slice(0, 1).toUpperCase()}
              </span>
              <span className="grow">
                <div className="row-title">{e.name || 'Без названия'}</div>
                <div className="row-sub">{e.username || 'без логина'}</div>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Menu />);
