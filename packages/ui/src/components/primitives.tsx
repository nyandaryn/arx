import { passwordStrength } from '@arx/core';
import { AlertTriangle, Check, Copy, Eye, EyeOff, X } from 'lucide-react';
import {
  type ButtonHTMLAttributes,
  createContext,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { usePlatform } from '../context.tsx';
import { describeError } from '../errors.ts';

// ------------------------------------------------------------------------------------------- buttons

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'danger' | 'ghost' | 'default';
  size?: 'sm' | 'lg';
  block?: boolean;
  busy?: boolean;
  icon?: ReactNode;
};

export function Button({
  variant = 'default',
  size,
  block,
  busy,
  icon,
  className,
  children,
  ...rest
}: ButtonProps) {
  const cls = [
    'btn',
    variant !== 'default' && `btn-${variant}`,
    size && `btn-${size}`,
    block && 'btn-block',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button type="button" className={cls} disabled={busy || rest.disabled} {...rest}>
      {busy ? <span className="spinner" /> : icon}
      {children}
    </button>
  );
}

export function IconButton({
  label,
  className,
  small,
  active,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; small?: boolean; active?: boolean }) {
  return (
    <button
      type="button"
      className={['icon-btn', small && 'sm', active && 'active', className].filter(Boolean).join(' ')}
      title={label}
      aria-label={label}
      {...rest}
    >
      {children}
    </button>
  );
}

// --------------------------------------------------------------------------------------------- forms

/** The id a `Field` gives its first control, so the label and the hint point at it. */
const FieldContext = createContext<{ id: string; describedBy?: string } | null>(null);

function useFieldControl(id: string | undefined) {
  const field = useContext(FieldContext);
  return {
    id: id ?? field?.id,
    'aria-describedby': field?.describedBy,
  };
}

export function Field(props: {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const note = props.error ?? props.hint;
  const noteId = note ? `${id}-note` : undefined;
  return (
    <FieldContext.Provider value={{ id, describedBy: noteId }}>
      <div className="field">
        {props.label && <label htmlFor={id}>{props.label}</label>}
        {props.children}
        {props.error ? (
          <div className="field-error" id={noteId} role="alert">
            {props.error}
          </div>
        ) : props.hint ? (
          <div className="field-hint" id={noteId}>
            {props.hint}
          </div>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}

export function TextInput({ className, id, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  const control = useFieldControl(id);
  return <input className={['input', className].filter(Boolean).join(' ')} {...control} {...rest} />;
}

export function TextArea({ className, id, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const control = useFieldControl(id);
  return <textarea className={['textarea', className].filter(Boolean).join(' ')} {...control} {...rest} />;
}

export function Select({ className, id, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  const control = useFieldControl(id);
  return <select className={['select', className].filter(Boolean).join(' ')} {...control} {...rest} />;
}

/** Password input with a reveal toggle and optional extra buttons (generate, copy). */
export function PasswordInput({
  value,
  onChange,
  extra,
  id,
  autoComplete = 'current-password',
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  value: string;
  onChange: (value: string) => void;
  extra?: ReactNode;
}) {
  const [shown, setShown] = useState(false);
  const control = useFieldControl(id);
  return (
    <div className="input-group">
      <input
        {...control}
        className="input mono"
        type={shown ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        spellCheck={false}
        autoCapitalize="off"
        {...rest}
      />
      <IconButton
        label={shown ? 'Скрыть' : 'Показать'}
        small
        onClick={() => setShown((s) => !s)}
        tabIndex={-1}
      >
        {shown ? <EyeOff size={16} /> : <Eye size={16} />}
      </IconButton>
      {extra}
    </div>
  );
}

const STRENGTH_LABELS = ['Очень слабый', 'Слабый', 'Средний', 'Хороший', 'Сильный'];

export function StrengthMeter({ password }: { password: string }) {
  const score = password ? passwordStrength(password) : 0;
  return (
    <div className="stack-sm">
      <div className="strength" data-score={password ? Math.max(score, 1) : 0}>
        <span />
        <span />
        <span />
        <span />
      </div>
      {password && <div className="field-hint">Надёжность: {STRENGTH_LABELS[score]}</div>}
    </div>
  );
}

export function Checkbox(props: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="check">
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} />
      <span>{props.children}</span>
    </label>
  );
}

export function ErrorAlert({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="alert alert-danger" role="alert">
      <AlertTriangle size={16} />
      <span>{typeof error === 'string' ? error : describeError(error)}</span>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- async

/** Runs an async action with busy and error state; errors are kept, not thrown. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (...args: A): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fnRef.current(...args);
    } catch (e) {
      if (mounted.current) setError(e);
      return undefined;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, []);
  return { run, busy, error, setError };
}

// -------------------------------------------------------------------------------------------- toasts

interface Toast {
  id: number;
  text: string;
  error?: boolean;
}

const ToastContext = createContext<(text: string, opts?: { error?: boolean }) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((text: string, opts: { error?: boolean } = {}) => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-2), { id, text, ...opts }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), opts.error ? 5000 : 2200);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.error ? ' error' : ''}`}>
            {t.error ? <AlertTriangle size={15} /> : <Check size={15} />}
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

/** Copies through the platform (the extension clears secrets from the clipboard later) and says so. */
export function useCopy() {
  const platform = usePlatform();
  const toast = useToast();
  return useCallback(
    async (text: string, what: string, sensitive = true) => {
      try {
        await platform.copy(text, { sensitive });
        toast(`${what}: скопировано`);
      } catch (e) {
        toast(describeError(e), { error: true });
      }
    },
    [platform, toast],
  );
}

export function CopyButton({
  value,
  what,
  sensitive = true,
}: {
  value: string;
  what: string;
  sensitive?: boolean;
}) {
  const copy = useCopy();
  return (
    <IconButton
      label={`Копировать: ${what.toLowerCase()}`}
      small
      onClick={() => copy(value, what, sensitive)}
      disabled={!value}
    >
      <Copy size={16} />
    </IconButton>
  );
}

// -------------------------------------------------------------------------------------------- modals

export function Modal(props: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const titleId = useId();
  const { onClose } = props;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop click closes; Escape is handled above
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`modal${props.wide ? ' wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="modal-head">
          <h2 id={titleId} className="grow">
            {props.title}
          </h2>
          <IconButton label="Закрыть" onClick={onClose}>
            <X size={18} />
          </IconButton>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  );
}

/** Asks for the master password before a sensitive action, and runs it. */
export function PasswordPrompt(props: {
  title: string;
  description?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: (password: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [password, setPassword] = useState('');
  const action = useAction(props.onConfirm);
  const submit = async () => {
    const res = await action.run(password);
    if (res !== undefined) props.onClose();
  };
  return (
    <Modal
      title={props.title}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Отмена</Button>
          <Button
            variant={props.danger ? 'danger' : 'primary'}
            busy={action.busy}
            disabled={!password}
            onClick={submit}
          >
            {props.confirmLabel}
          </Button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (password) void submit();
        }}
      >
        {props.description && <div className="muted">{props.description}</div>}
        <Field label="Мастер-пароль">
          <PasswordInput value={password} onChange={setPassword} autoFocus />
        </Field>
        <ErrorAlert error={action.error} />
      </form>
    </Modal>
  );
}

export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<unknown> | unknown;
  onClose: () => void;
}) {
  const action = useAction(async () => {
    await props.onConfirm();
    return true;
  });
  return (
    <Modal
      title={props.title}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Отмена</Button>
          <Button
            variant={props.danger ? 'danger' : 'primary'}
            busy={action.busy}
            onClick={async () => {
              if (await action.run()) props.onClose();
            }}
          >
            {props.confirmLabel}
          </Button>
        </>
      }
    >
      <div className="stack">
        <div className="muted">{props.children}</div>
        <ErrorAlert error={action.error} />
      </div>
    </Modal>
  );
}

// --------------------------------------------------------------------------------------------- brand

export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path
        d="M8 25V12l3-2v-3h3v2h4V7h3v3l3 2v13h-6v-5a2 2 0 0 0-4 0v5z"
        fill="var(--accent-text)"
        fillRule="evenodd"
      />
    </svg>
  );
}

export function Brand() {
  return (
    <div className="brand">
      <Logo />
      <span>Arx</span>
    </div>
  );
}
