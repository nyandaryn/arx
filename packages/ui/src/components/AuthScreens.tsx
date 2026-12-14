import type { ServerInfo } from '@arx/shared';
import { Lock, LogOut, ShieldAlert } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { useSnapshot, useVault } from '../context.tsx';
import { errorCode } from '../errors.ts';
import {
  Brand,
  Button,
  Checkbox,
  ErrorAlert,
  Field,
  PasswordInput,
  StrengthMeter,
  TextInput,
  useAction,
} from './primitives.tsx';

export const MIN_MASTER_PASSWORD = 12;

/** Login and registration. `serverEditable` shows the server address (the extension); the web vault uses its own origin. */
export function AuthScreen(props: { serverEditable: boolean; footer?: ReactNode }) {
  const snapshot = useSnapshot();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [server, setServer] = useState(snapshot.serverUrl);
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const vault = useVault();

  useEffect(() => {
    let cancelled = false;
    setInfo(null);
    const url = server.trim();
    if (!/^https?:\/\/[^/]+/.test(url)) return;
    const timer = setTimeout(() => {
      vault
        .serverInfo(url)
        .then((i) => !cancelled && setInfo(i))
        .catch(() => {});
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [server, vault]);

  return (
    <div className="auth-wrap">
      <div className="auth stack-lg">
        <Brand />
        {snapshot.sessionRejected && (
          <div className="alert alert-info" role="status">
            <ShieldAlert size={16} />
            <span>Сессия завершена: истёк срок, её отозвали или сменили мастер-пароль. Войдите снова.</span>
          </div>
        )}
        <div className="tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            className={`tab${mode === 'login' ? ' active' : ''}`}
            onClick={() => setMode('login')}
          >
            Вход
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            className={`tab${mode === 'register' ? ' active' : ''}`}
            onClick={() => setMode('register')}
          >
            Регистрация
          </button>
        </div>
        {props.serverEditable && (
          <Field label="Сервер" hint={info ? `Arx ${info.version}` : 'Адрес вашего сервера Arx'}>
            <TextInput
              value={server}
              onChange={(e) => setServer(e.target.value)}
              placeholder="https://arx.example.com"
              spellCheck={false}
              autoCapitalize="off"
              inputMode="url"
            />
          </Field>
        )}
        {mode === 'login' ? (
          <LoginForm server={server.trim()} />
        ) : (
          <RegisterForm server={server.trim()} info={info} />
        )}
        {props.footer}
      </div>
    </div>
  );
}

function LoginForm({ server }: { server: string }) {
  const vault = useVault();
  const snapshot = useSnapshot();
  const [email, setEmail] = useState(snapshot.email);
  const [password, setPassword] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [code, setCode] = useState('');

  const login = useAction(async () => {
    try {
      await vault.login(
        server,
        email.trim(),
        password,
        needs2fa ? (useRecovery ? { recoveryCode: code } : { totp: code }) : {},
      );
    } catch (e) {
      if (errorCode(e) === 'two_factor_required') {
        setNeeds2fa(true);
        return;
      }
      throw e;
    }
  });

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void login.run();
      }}
    >
      {!needs2fa ? (
        <>
          <Field label="E-mail">
            <TextInput
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="username"
              autoFocus={!email}
              required
            />
          </Field>
          <Field label="Мастер-пароль">
            <PasswordInput value={password} onChange={setPassword} autoFocus={!!email} required />
          </Field>
        </>
      ) : (
        <>
          <div className="alert alert-info">
            <ShieldAlert size={16} />
            <span>
              {useRecovery
                ? 'Введите код восстановления. Он отключит двухфакторную аутентификацию — включите её заново после входа.'
                : 'Введите 6-значный код из приложения-аутентификатора.'}
            </span>
          </div>
          <Field label={useRecovery ? 'Код восстановления' : 'Код'}>
            <TextInput
              className="mono"
              value={code}
              onChange={(e) =>
                setCode(useRecovery ? e.target.value : e.target.value.replace(/\D/g, '').slice(0, 6))
              }
              inputMode={useRecovery ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              autoFocus
              placeholder={useRecovery ? 'XXXXX-XXXXX-XXXXX-XXXXX' : '123456'}
            />
          </Field>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setUseRecovery((r) => !r);
              setCode('');
            }}
          >
            {useRecovery ? 'Ввести код из приложения' : 'Нет доступа к приложению?'}
          </button>
        </>
      )}
      <ErrorAlert error={login.error} />
      <Button
        type="submit"
        variant="primary"
        size="lg"
        block
        busy={login.busy}
        disabled={!server || !email || !password}
      >
        {login.busy ? 'Проверяем…' : 'Войти'}
      </Button>
    </form>
  );
}

function RegisterForm({ server, info }: { server: string; info: ServerInfo | null }) {
  const vault = useVault();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [invite, setInvite] = useState('');
  const [understood, setUnderstood] = useState(false);
  const [tried, setTried] = useState(false);

  const tooShort = password.length < MIN_MASTER_PASSWORD;
  const mismatch = confirm !== password;
  const needsInvite = info?.signup === 'invite';

  const register = useAction(async () => {
    setTried(true);
    if (tooShort || mismatch || !understood) return;
    await vault.register(server, email.trim(), password, needsInvite ? { invite: invite.trim() } : {});
  });

  if (info?.signup === 'closed') {
    return (
      <div className="alert alert-warning">
        Регистрация на этом сервере закрыта. Попросите администратора создать аккаунт.
      </div>
    );
  }

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void register.run();
      }}
    >
      <Field label="E-mail">
        <TextInput
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="username"
          required
        />
      </Field>
      <Field
        label="Мастер-пароль"
        error={tried && tooShort ? `Не короче ${MIN_MASTER_PASSWORD} символов` : undefined}
        hint="Единственный ключ к хранилищу. Длинная фраза из нескольких слов надёжнее короткого сложного пароля."
      >
        <PasswordInput value={password} onChange={setPassword} autoComplete="new-password" required />
        <StrengthMeter password={password} />
      </Field>
      <Field label="Повторите мастер-пароль" error={tried && mismatch ? 'Пароли не совпадают' : undefined}>
        <PasswordInput value={confirm} onChange={setConfirm} autoComplete="new-password" required />
      </Field>
      {needsInvite && (
        <Field label="Код приглашения" hint="Выдаёт администратор сервера">
          <TextInput className="mono" value={invite} onChange={(e) => setInvite(e.target.value)} required />
        </Field>
      )}
      <div className="alert alert-warning">
        <ShieldAlert size={16} />
        <span>
          Сервер хранит только зашифрованные данные. Если вы забудете мастер-пароль, восстановить хранилище не
          сможет никто.
        </span>
      </div>
      <Checkbox checked={understood} onChange={setUnderstood}>
        Я запомнил(а) мастер-пароль
      </Checkbox>
      {tried && !understood && <div className="field-error">Подтвердите, что запомнили пароль</div>}
      <ErrorAlert error={register.error} />
      <Button
        type="submit"
        variant="primary"
        size="lg"
        block
        busy={register.busy}
        disabled={!server || !email}
      >
        {register.busy ? 'Создаём ключи…' : 'Создать аккаунт'}
      </Button>
    </form>
  );
}

export function UnlockScreen(props: { footer?: ReactNode }) {
  const vault = useVault();
  const snapshot = useSnapshot();
  const [password, setPassword] = useState('');
  const unlock = useAction(() => vault.unlock(password));
  const logout = useAction(() => vault.logout());

  return (
    <div className="auth-wrap">
      <form
        className="auth stack-lg"
        onSubmit={(e) => {
          e.preventDefault();
          void unlock.run();
        }}
      >
        <Brand />
        <div className="stack-sm">
          <h1>Хранилище заблокировано</h1>
          <div className="muted">
            {snapshot.email} · {snapshot.serverUrl.replace(/^https?:\/\//, '')}
          </div>
        </div>
        <Field label="Мастер-пароль">
          <PasswordInput value={password} onChange={setPassword} autoFocus required />
        </Field>
        <ErrorAlert error={unlock.error} />
        <Button
          type="submit"
          variant="primary"
          size="lg"
          block
          busy={unlock.busy}
          icon={<Lock size={16} />}
          disabled={!password}
        >
          Разблокировать
        </Button>
        <Button
          variant="ghost"
          icon={<LogOut size={15} />}
          busy={logout.busy}
          onClick={() => void logout.run()}
        >
          Выйти из аккаунта
        </Button>
        {props.footer}
      </form>
    </div>
  );
}
