import { Button, Checkbox, describeError, usePlatform, useSnapshot, useToast, useVault } from '@arx/ui';
import { ExternalLink, LogOut, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { rpc } from '../shared/client.ts';
import type { ExtensionSettings } from '../shared/messages.ts';

const LOCK_CHOICES: [number, string][] = [
  [1, '1 минута'],
  [5, '5 минут'],
  [15, '15 минут'],
  [30, '30 минут'],
  [60, '1 час'],
  [240, '4 часа'],
  [0, 'Только при закрытии браузера'],
];

const CLIPBOARD_CHOICES: [number, string][] = [
  [30, '30 секунд'],
  [60, '1 минута'],
  [120, '2 минуты'],
  [300, '5 минут'],
  [0, 'Не очищать'],
];

export function SettingsView() {
  const snapshot = useSnapshot();
  const vault = useVault();
  const platform = usePlatform();
  const toast = useToast();
  const [settings, setSettings] = useState<ExtensionSettings | null>(null);

  useEffect(() => {
    void rpc<ExtensionSettings>('getSettings').then(setSettings);
  }, []);

  const update = async (patch: Partial<ExtensionSettings>) => {
    try {
      setSettings(await rpc<ExtensionSettings>('updateSettings', patch));
    } catch (e) {
      toast(describeError(e), { error: true });
    }
  };

  if (!settings) return null;
  const webVault = snapshot.activeUrl;

  return (
    <div className="popup-pad stack">
      <div className="section">
        <div className="section-title">Аккаунт</div>
        <div className="kv">
          <div className="kv-body">
            <div className="kv-value ellipsis">{snapshot.email}</div>
            <div className="kv-label ellipsis">{webVault.replace(/^https?:\/\//, '')}</div>
          </div>
        </div>
        <div className="popup-pad row-flex wrap">
          <Button size="sm" icon={<ExternalLink size={15} />} onClick={() => platform.openUrl(webVault)}>
            Веб-хранилище
          </Button>
          <Button size="sm" icon={<LogOut size={15} />} onClick={() => void vault.logout()}>
            Выйти
          </Button>
        </div>
        <p className="popup-pad small faint">
          Импорт из Chrome, экспорт, двухфакторная защита аккаунта и сеансы — в веб-хранилище.
        </p>
      </div>

      <div className="section">
        <div className="section-title">Блокировка</div>
        <div className="popup-pad stack-sm">
          <label className="stack-sm">
            <span className="label">Заблокировать после бездействия системы</span>
            <select
              className="select"
              value={settings.lockMinutes}
              onChange={(e) => void update({ lockMinutes: Number(e.target.value) })}
            >
              {LOCK_CHOICES.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Checkbox
            checked={settings.lockOnSystemLock}
            onChange={(v) => void update({ lockOnSystemLock: v })}
          >
            Блокировать вместе с экраном компьютера
          </Checkbox>
          <label className="stack-sm">
            <span className="label">Очищать буфер обмена после копирования пароля</span>
            <select
              className="select"
              value={settings.clipboardClearSeconds}
              onChange={(e) => void update({ clipboardClearSeconds: Number(e.target.value) })}
            >
              {CLIPBOARD_CHOICES.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="section">
        <div className="section-title">На сайтах</div>
        <div className="popup-pad stack-sm">
          <Checkbox checked={settings.offerToSave} onChange={(v) => void update({ offerToSave: v })}>
            Предлагать сохранить пароль после входа
          </Checkbox>
          <Checkbox checked={settings.inlineMenu} onChange={(v) => void update({ inlineMenu: v })}>
            Кнопка Arx в полях логина
          </Checkbox>
          <Checkbox checked={settings.passkeys} onChange={(v) => void update({ passkeys: v })}>
            Сохранять и использовать passkeys
          </Checkbox>
          <p className="small faint">Заполнить логин: Ctrl+Shift+L. Открыть Arx: Ctrl+Shift+Y.</p>
        </div>
      </div>

      {settings.neverSave.length > 0 && (
        <div className="section">
          <div className="section-title">Не предлагать сохранение</div>
          <div className="list">
            {settings.neverSave.map((domain) => (
              <div key={domain} className="row-flex popup-never">
                <span className="grow ellipsis">{domain}</span>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={`Убрать ${domain}`}
                  title="Убрать"
                  onClick={() => void update({ neverSave: settings.neverSave.filter((d) => d !== domain) })}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
