import type { SessionInfo, TwoFactorSetupResponse } from '@arx/shared';
import { KeySquare, LogOut, Monitor, Puzzle, RefreshCw, ShieldCheck, ShieldOff, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { renderSVG } from 'uqr';
import { useSnapshot, useVault } from '../context.tsx';
import { describeError } from '../errors.ts';
import { MIN_MASTER_PASSWORD } from './AuthScreens.tsx';
import {
  Button,
  CopyButton,
  ErrorAlert,
  Field,
  Modal,
  PasswordInput,
  PasswordPrompt,
  StrengthMeter,
  TextInput,
  useAction,
  useToast,
} from './primitives.tsx';

function formatDate(iso: string) {
  return new Date(iso).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
}

export function SecurityPanel() {
  const snapshot = useSnapshot();
  const account = snapshot.account;
  const [dialog, setDialog] = useState<'password' | '2fa-on' | '2fa-off' | 'rotate' | 'delete' | null>(null);
  const vault = useVault();
  const toast = useToast();
  if (!account) return null;

  return (
    <div className="stack-lg">
      <div className="section">
        <div className="section-title">Аккаунт</div>
        <div className="kv">
          <div className="kv-body">
            <div className="kv-value">{account.email}</div>
            <div className="kv-label">
              {snapshot.activeUrl} · с {new Date(account.createdAt).toLocaleDateString('ru-RU')}
            </div>
          </div>
        </div>
        {snapshot.nodes.length > 1 && (
          <div className="kv">
            <div className="kv-body">
              <div className="kv-value">Серверы кластера</div>
              <div className="kv-label">
                {snapshot.nodes.map((url) => url.replace(/^https?:\/\//, '')).join(', ')}
                {snapshot.activeUrl !== snapshot.serverUrl &&
                  `. ${snapshot.serverUrl.replace(/^https?:\/\//, '')} недоступен, работает запасной`}
              </div>
            </div>
          </div>
        )}
        <div className="kv">
          <div className="kv-body">
            <div className="kv-value">Мастер-пароль</div>
            <div className="kv-label">
              Argon2id · {account.kdf.memoryKiB / 1024} МиБ · {account.kdf.iterations} итер. ·{' '}
              {account.kdf.parallelism} потока
            </div>
          </div>
          <Button size="sm" onClick={() => setDialog('password')}>
            Сменить
          </Button>
        </div>
        <div className="kv">
          {account.twoFactorEnabled ? (
            <ShieldCheck size={18} className="success-text" />
          ) : (
            <ShieldOff size={18} className="faint" />
          )}
          <div className="kv-body">
            <div className="kv-value">Двухфакторный вход</div>
            <div className="kv-label">
              {account.twoFactorEnabled ? 'Включён: при входе нужен код из приложения' : 'Выключен'}
            </div>
          </div>
          {account.twoFactorEnabled ? (
            <Button size="sm" onClick={() => setDialog('2fa-off')}>
              Выключить
            </Button>
          ) : (
            <Button size="sm" variant="primary" onClick={() => setDialog('2fa-on')}>
              Включить
            </Button>
          )}
        </div>
      </div>

      <Sessions />

      <div className="section">
        <div className="section-title">Ключи</div>
        <div className="kv">
          <RefreshCw size={18} className="faint" />
          <div className="kv-body">
            <div className="kv-value">Сменить ключ шифрования</div>
            <div className="kv-label">
              Перешифровать всё хранилище новым ключом и завершить остальные сессии. Нужно, если ключ мог
              утечь.
            </div>
          </div>
          <Button size="sm" onClick={() => setDialog('rotate')}>
            Сменить ключ
          </Button>
        </div>
        <div className="kv">
          <Trash2 size={18} className="danger-text" />
          <div className="kv-body">
            <div className="kv-value">Удалить аккаунт</div>
            <div className="kv-label">Аккаунт и всё хранилище будут удалены с сервера безвозвратно.</div>
          </div>
          <Button size="sm" variant="danger" onClick={() => setDialog('delete')}>
            Удалить
          </Button>
        </div>
      </div>

      {dialog === 'password' && <ChangePasswordDialog onClose={() => setDialog(null)} />}
      {dialog === '2fa-on' && <EnableTwoFactorDialog onClose={() => setDialog(null)} />}
      {dialog === '2fa-off' && <DisableTwoFactorDialog onClose={() => setDialog(null)} />}
      {dialog === 'rotate' && (
        <PasswordPrompt
          title="Сменить ключ шифрования"
          description="Все записи будут перешифрованы новым ключом, остальные устройства потребуют входа заново."
          confirmLabel="Сменить ключ"
          onClose={() => setDialog(null)}
          onConfirm={async (password) => {
            await vault.rotateKey(password);
            toast('Ключ шифрования заменён');
            return true;
          }}
        />
      )}
      {dialog === 'delete' && (
        <PasswordPrompt
          title={`Удалить аккаунт ${account.email}?`}
          description="Это удалит все записи, passkeys и коды 2FA на сервере. Отменить нельзя. Сначала сделайте экспорт, если данные нужны."
          confirmLabel="Удалить навсегда"
          danger
          onClose={() => setDialog(null)}
          onConfirm={async (password) => {
            await vault.deleteAccount(password);
            return true;
          }}
        />
      )}
    </div>
  );
}

function Sessions() {
  const vault = useVault();
  const toast = useToast();
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => {
    vault.sessions().then(setSessions, setError);
  }, [vault]);
  useEffect(load, [load]);

  const revoke = async (id: string) => {
    try {
      await vault.revokeSession(id);
      toast('Сессия завершена');
      load();
    } catch (e) {
      toast(describeError(e), { error: true });
    }
  };

  return (
    <div className="section">
      <div className="section-title">Устройства и сессии</div>
      {error ? (
        <div className="kv">
          <ErrorAlert error={error} />
        </div>
      ) : !sessions ? (
        <div className="kv">
          <span className="spinner faint" />
        </div>
      ) : (
        sessions.map((s) => (
          <div className="kv" key={s.id}>
            {s.deviceType === 'extension' ? (
              <Puzzle size={18} className="faint" />
            ) : (
              <Monitor size={18} className="faint" />
            )}
            <div className="kv-body">
              <div className="kv-value">
                {s.deviceName} {s.current && <span className="badge badge-accent">это устройство</span>}
              </div>
              <div className="kv-label">
                {s.ip ?? 'IP неизвестен'} · активность {formatDate(s.lastUsedAt)}
              </div>
            </div>
            {!s.current && (
              <Button size="sm" variant="ghost" icon={<LogOut size={14} />} onClick={() => void revoke(s.id)}>
                Завершить
              </Button>
            )}
          </div>
        ))
      )}
    </div>
  );
}

function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const vault = useVault();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const action = useAction(async () => {
    if (next.length < MIN_MASTER_PASSWORD)
      throw new Error(`Новый пароль — не короче ${MIN_MASTER_PASSWORD} символов`);
    if (next !== confirm) throw new Error('Новые пароли не совпадают');
    await vault.changePassword(current, next);
    toast('Мастер-пароль изменён');
    onClose();
    return true;
  });
  return (
    <Modal
      title="Сменить мастер-пароль"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Отмена</Button>
          <Button
            variant="primary"
            busy={action.busy}
            onClick={() => void action.run()}
            disabled={!current || !next}
          >
            Сменить
          </Button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run();
        }}
      >
        <Field label="Текущий мастер-пароль">
          <PasswordInput value={current} onChange={setCurrent} autoFocus />
        </Field>
        <Field label="Новый мастер-пароль">
          <PasswordInput value={next} onChange={setNext} autoComplete="new-password" />
          <StrengthMeter password={next} />
        </Field>
        <Field label="Повторите новый пароль">
          <PasswordInput value={confirm} onChange={setConfirm} autoComplete="new-password" />
        </Field>
        <div className="alert">Остальные устройства выйдут из аккаунта; войдите на них с новым паролем.</div>
        <ErrorAlert error={action.error} />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function EnableTwoFactorDialog({ onClose }: { onClose: () => void }) {
  const vault = useVault();
  const [step, setStep] = useState<'password' | 'scan' | 'done'>('password');
  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState<TwoFactorSetupResponse | null>(null);
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState('');

  const start = useAction(async () => {
    setSetup(await vault.twoFactorSetup(password));
    setPassword('');
    setStep('scan');
  });
  const enable = useAction(async () => {
    setRecovery(await vault.twoFactorEnable(code));
    setStep('done');
  });

  const qr = setup
    ? `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(setup.uri, { border: 1 }))}`
    : '';

  return (
    <Modal title="Двухфакторный вход" onClose={onClose}>
      {step === 'password' && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void start.run();
          }}
        >
          <div className="muted">
            После включения для входа на новом устройстве понадобится код из приложения-аутентификатора
            (Google Authenticator, Aegis, 2FAS и т.п.).
          </div>
          <Field label="Мастер-пароль">
            <PasswordInput value={password} onChange={setPassword} autoFocus />
          </Field>
          <ErrorAlert error={start.error} />
          <div>
            <Button type="submit" variant="primary" busy={start.busy} disabled={!password}>
              Продолжить
            </Button>
          </div>
        </form>
      )}
      {step === 'scan' && setup && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void enable.run();
          }}
        >
          <div className="muted">Отсканируйте QR-код приложением-аутентификатором и введите код из него.</div>
          <img
            className="qr"
            src={qr}
            alt="QR-код для приложения-аутентификатора"
            style={{ alignSelf: 'center' }}
          />
          <Field label="Или введите ключ вручную">
            <div className="row-flex">
              <TextInput
                className="mono grow"
                readOnly
                value={setup.secret.replace(/(.{4})/g, '$1 ').trim()}
              />
              <CopyButton value={setup.secret} what="Ключ" />
            </div>
          </Field>
          <Field label="Код из приложения">
            <TextInput
              className="mono"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              autoFocus
            />
          </Field>
          <ErrorAlert error={enable.error} />
          <div>
            <Button type="submit" variant="primary" busy={enable.busy} disabled={code.length !== 6}>
              Включить
            </Button>
          </div>
        </form>
      )}
      {step === 'done' && (
        <div className="stack">
          <div className="alert alert-success">
            <KeySquare size={16} />
            <span>Двухфакторный вход включён.</span>
          </div>
          <div className="muted">
            Сохраните код восстановления в надёжном месте (не в этом хранилище). Он позволит войти, если
            телефон потерян, и отключит 2FA. Код показывается один раз.
          </div>
          <div className="recovery">{recovery}</div>
          <div className="row-flex">
            <CopyButton value={recovery} what="Код восстановления" />
            <span className="spacer" />
            <Button variant="primary" onClick={onClose}>
              Я сохранил(а) код
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function DisableTwoFactorDialog({ onClose }: { onClose: () => void }) {
  const vault = useVault();
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const action = useAction(async () => {
    await vault.twoFactorDisable(password, code);
    toast('Двухфакторный вход выключен');
    onClose();
  });
  return (
    <Modal title="Выключить двухфакторный вход" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run();
        }}
      >
        <Field label="Мастер-пароль">
          <PasswordInput value={password} onChange={setPassword} autoFocus />
        </Field>
        <Field label="Код из приложения">
          <TextInput
            className="mono"
            inputMode="numeric"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
        </Field>
        <ErrorAlert error={action.error} />
        <div>
          <Button type="submit" variant="danger" busy={action.busy} disabled={!password || code.length !== 6}>
            Выключить
          </Button>
        </div>
      </form>
    </Modal>
  );
}
