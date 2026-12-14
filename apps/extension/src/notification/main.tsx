/**
 * Save bar, framed into the page by the content script. Web-accessible, so it gets only the `framed` RPC
 * methods, which act on its own tab and never return the password.
 */
import { describeError } from '@arx/ui/errors';
import { X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@arx/ui/styles.css';
import '../shared/extension.css';
import { connectVault, rpc } from '../shared/client.ts';
import { Mark } from '../shared/mark.tsx';
import type { PendingSave } from '../shared/messages.ts';

function Bar() {
  const [view, setView] = useState<PendingSave | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    void rpc<PendingSave | null>('barView').then(setView, () => setView(null));
  }, []);

  useEffect(() => {
    load();
    const disconnect = connectVault(load);
    const timer = setInterval(load, 30_000);
    return () => {
      disconnect();
      clearInterval(timer);
    };
  }, [load]);

  // Expired or already handled: ask the worker to take the bar down.
  useEffect(() => {
    if (view === null) void rpc('barResolve', 'dismiss').catch(() => undefined);
  }, [view]);

  // The frame cannot size itself to its content: report the bar's height so the content script fits it.
  const shown = !!view;
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!shown || !bar) return;
    const observer = new ResizeObserver(() => {
      void rpc('barHeight', bar.getBoundingClientRect().height).catch(() => undefined);
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [shown]);

  const resolve = async (action: 'save' | 'never' | 'dismiss') => {
    setBusy(true);
    setError(null);
    try {
      await rpc('barResolve', action);
    } catch (e) {
      setError(describeError(e));
      setBusy(false);
    }
  };

  if (!view) return null;
  const title = view.locked
    ? 'Сохранить пароль в Arx?'
    : view.kind === 'update'
      ? `Обновить пароль в «${view.entryName ?? view.host}»?`
      : 'Сохранить пароль в Arx?';

  return (
    <div className="bar" ref={barRef}>
      <div className="bar-head">
        <Mark size={26} />
        <div className="grow">
          <div className="row-title">{title}</div>
          <div className="row-sub">
            {view.host}
            {view.username ? ` · ${view.username}` : ''}
          </div>
        </div>
        <button
          type="button"
          className="icon-btn sm"
          aria-label="Закрыть"
          title="Закрыть"
          onClick={() => void resolve('dismiss')}
        >
          <X size={16} />
        </button>
      </div>
      {error ? (
        <div className="small danger-text">{error}</div>
      ) : view.locked ? (
        <div className="small muted">Arx заблокирован. Разблокируйте его — и сохраните пароль отсюда.</div>
      ) : null}
      <div className="bar-actions">
        {view.locked ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void rpc('openPopup')}>
            Разблокировать
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void resolve('save')}
          >
            {busy && <span className="spinner" />}
            {view.kind === 'update' ? 'Обновить' : 'Сохранить'}
          </button>
        )}
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void resolve('dismiss')}>
          Не сейчас
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm bar-never"
          disabled={busy}
          onClick={() => void resolve('never')}
        >
          Никогда для сайта
        </button>
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Bar />);
