import {
  displayHost,
  isLogin,
  type LoginItem,
  parseTotp,
  serverLabel,
  type TotpConfig,
  totpCode,
  totpCounter,
  totpRemaining,
  type VaultEntry,
} from '@arx/core';
import { Copy, KeyRound, Server, ShieldCheck, SquareTerminal, Star, StickyNote } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useNow } from '../context.tsx';
import { IconButton, useCopy } from './primitives.tsx';

function hue(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return h % 360;
}

export function itemSubtitle(entry: VaultEntry): string {
  if (isLogin(entry)) {
    const { username, uris } = entry.item.login;
    return username || (uris[0] ? displayHost(uris[0].uri) : '');
  }
  if (entry.item.type === 'note') return entry.item.notes.split('\n')[0]?.slice(0, 80) ?? '';
  if (entry.item.type === 'ssh') return entry.item.ssh.fingerprint;
  if (entry.item.type === 'server') return serverLabel(entry.item.server);
  return '';
}

export function ItemAvatar({ entry, size }: { entry: VaultEntry; size?: 'sm' | 'lg' }) {
  const cls = ['avatar', size].filter(Boolean).join(' ');
  if (entry.item.type === 'note') {
    return (
      <span className={`${cls} note`}>
        <StickyNote size={size === 'lg' ? 22 : 16} />
      </span>
    );
  }
  if (entry.item.type === 'ssh') {
    return (
      <span className={`${cls} note`}>
        <SquareTerminal size={size === 'lg' ? 22 : 16} />
      </span>
    );
  }
  if (entry.item.type === 'server') {
    return (
      <span className={`${cls} note`}>
        <Server size={size === 'lg' ? 22 : 16} />
      </span>
    );
  }
  const host = isLogin(entry) && entry.item.login.uris[0] ? displayHost(entry.item.login.uris[0].uri) : '';
  const label = (entry.item.name || host || '?').trim();
  const letter = [...label][0] ?? '?';
  return (
    <span className={cls} style={{ background: `hsl(${hue(host || label)} 52% 47%)` }} aria-hidden="true">
      {letter}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------- TOTP

function useTotpConfig(totp: string): TotpConfig | null {
  return useMemo(() => {
    try {
      return parseTotp(totp);
    } catch {
      return null;
    }
  }, [totp]);
}

/** The current code for an otpauth URI / secret, refreshed every period. */
export function useTotp(totp: string): { code: string; remaining: number; period: number } | null {
  const config = useTotpConfig(totp);
  const now = useNow(1000);
  const counter = config ? totpCounter(config.period, now) : 0;
  const [code, setCode] = useState('');
  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    totpCode(config, counter * config.period * 1000).then((c) => {
      if (!cancelled) setCode(c);
    });
    return () => {
      cancelled = true;
    };
  }, [config, counter]);
  if (!config || !code) return null;
  return { code, remaining: totpRemaining(config, now), period: config.period };
}

export function formatCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

export function CountdownRing({ remaining, period }: { remaining: number; period: number }) {
  const r = 9;
  const c = 2 * Math.PI * r;
  const expiring = remaining <= 5;
  return (
    <span className={`ring${expiring ? ' expiring' : ''}`} title={`${remaining} с`}>
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        <circle className="track" cx="12" cy="12" r={r} />
        <circle
          className="bar"
          cx="12"
          cy="12"
          r={r}
          strokeDasharray={c}
          strokeDashoffset={c * (1 - remaining / period)}
        />
      </svg>
      <span className="ring-num">{remaining}</span>
    </span>
  );
}

export function TotpCode({ totp, small }: { totp: string; small?: boolean }) {
  const state = useTotp(totp);
  if (!state) return <span className="danger-text small">Некорректный секрет 2FA</span>;
  return (
    <span className="totp">
      <span className={`totp-code${small ? ' sm' : ''}${state.remaining <= 5 ? ' expiring' : ''}`}>
        {formatCode(state.code)}
      </span>
      <CountdownRing remaining={state.remaining} period={state.period} />
    </span>
  );
}

/** Copy button that copies the code valid right now. */
export function CopyTotpButton({ totp }: { totp: string }) {
  const state = useTotp(totp);
  const copy = useCopy();
  return (
    <IconButton
      label="Копировать код"
      small
      disabled={!state}
      onClick={() => state && copy(state.code, 'Код 2FA')}
    >
      <Copy size={16} />
    </IconButton>
  );
}

// ---------------------------------------------------------------------------------------------- list

export function ItemRow(props: {
  entry: VaultEntry;
  active?: boolean;
  onSelect: () => void;
  actions?: ReactNode;
}) {
  const { entry } = props;
  const login = isLogin(entry) ? (entry.item as LoginItem) : null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: the row contains its own buttons, so it cannot be a <button>
    <div
      className={`row${props.active ? ' active' : ''}`}
      role="button"
      tabIndex={0}
      onClick={props.onSelect}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          props.onSelect();
        }
      }}
    >
      <ItemAvatar entry={entry} />
      <div className="grow">
        <div className="row-title">
          {entry.item.name || 'Без названия'}
          {entry.item.type !== 'folder' && entry.item.favorite && (
            <Star
              size={12}
              fill="currentColor"
              style={{ marginLeft: 6, color: 'var(--warning)', verticalAlign: '-1px' }}
            />
          )}
        </div>
        <div className="row-sub">{itemSubtitle(entry) || ' '}</div>
      </div>
      {login && (login.login.totp || login.login.passkeys.length > 0) && (
        <span className="row-flex faint" style={{ gap: 4 }}>
          {login.login.totp && <ShieldCheck size={14} aria-label="Есть 2FA" />}
          {login.login.passkeys.length > 0 && <KeyRound size={14} aria-label="Есть passkey" />}
        </span>
      )}
      {props.actions && (
        // biome-ignore lint/a11y/noStaticElementInteractions: stops row selection when an action is used
        // biome-ignore lint/a11y/useKeyWithClickEvents: only stops propagation
        <div className="row-actions" onClick={(e) => e.stopPropagation()}>
          {props.actions}
        </div>
      )}
    </div>
  );
}
