import {
  displayHost,
  type EditableItem,
  isLogin,
  type LoginItem,
  parseWebUrl,
  type SshKeyItem,
  sshKeyFileName,
  sshKeyLabel,
  type VaultEntry,
} from '@arx/core';
import {
  ArrowLeft,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Pencil,
  RotateCcw,
  Star,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { usePlatform, useSnapshot, useVault } from '../context.tsx';
import { describeError } from '../errors.ts';
import { CopyTotpButton, ItemAvatar, TotpCode } from './items.tsx';
import { Button, ConfirmDialog, CopyButton, IconButton, useToast } from './primitives.tsx';

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
}

const TYPE_NAMES: Record<EditableItem['type'], string> = {
  login: 'Логин',
  note: 'Заметка',
  ssh: 'SSH-ключ',
};

function SecretValue({ value }: { value: string }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <div className="kv-body">
        <div className="kv-label">Пароль</div>
        <div className="kv-value secret">{shown ? value : '•'.repeat(Math.min(value.length, 16))}</div>
      </div>
      <div className="kv-actions">
        <IconButton label={shown ? 'Скрыть' : 'Показать'} small onClick={() => setShown((s) => !s)}>
          {shown ? <EyeOff size={16} /> : <Eye size={16} />}
        </IconButton>
        <CopyButton value={value} what="Пароль" />
      </div>
    </>
  );
}

export function ItemDetail(props: {
  entry: VaultEntry;
  onEdit: () => void;
  onBack?: () => void;
  onDeleted?: () => void;
}) {
  const { entry } = props;
  const vault = useVault();
  const platform = usePlatform();
  const toast = useToast();
  const snapshot = useSnapshot();
  const [confirm, setConfirm] = useState<'delete' | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const item = entry.item;
  if (item.type === 'folder') return null;
  const login = isLogin(entry) ? (entry.item as LoginItem) : null;
  const folder = item.folderId ? snapshot.entries.find((e) => e.id === item.folderId) : undefined;

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      if (done) toast(done);
    } catch (e) {
      toast(describeError(e), { error: true });
    }
  };

  return (
    <div className="detail">
      <div className="detail-head">
        {props.onBack && (
          <IconButton label="Назад" className="detail-back" onClick={props.onBack}>
            <ArrowLeft size={18} />
          </IconButton>
        )}
        <ItemAvatar entry={entry} size="lg" />
        <div className="grow">
          <h2>{item.name || 'Без названия'}</h2>
          <div className="faint small">
            {TYPE_NAMES[item.type]}
            {folder ? ` · ${folder.item.name}` : ''}
            {item.trashedAt ? ' · в корзине' : ''}
          </div>
        </div>
        {!item.trashedAt && (
          <>
            <IconButton
              label={item.favorite ? 'Убрать из избранного' : 'В избранное'}
              active={item.favorite}
              onClick={() => run(() => vault.save({ ...item, favorite: !item.favorite }, entry.id))}
            >
              <Star size={18} fill={item.favorite ? 'currentColor' : 'none'} />
            </IconButton>
            <Button icon={<Pencil size={15} />} onClick={props.onEdit}>
              Изменить
            </Button>
          </>
        )}
      </div>

      {item.trashedAt && (
        <div className="alert alert-warning row-flex">
          <span className="grow">Запись в корзине.</span>
          <Button
            size="sm"
            icon={<RotateCcw size={14} />}
            onClick={() => run(() => vault.restore(entry.id), 'Восстановлено')}
          >
            Восстановить
          </Button>
          <Button size="sm" variant="danger" icon={<Trash2 size={14} />} onClick={() => setConfirm('delete')}>
            Удалить навсегда
          </Button>
        </div>
      )}

      {login && (login.login.username || login.login.password || login.login.totp) && (
        <div className="section">
          {login.login.username && (
            <div className="kv">
              <div className="kv-body">
                <div className="kv-label">Логин</div>
                <div className="kv-value">{login.login.username}</div>
              </div>
              <div className="kv-actions">
                <CopyButton value={login.login.username} what="Логин" sensitive={false} />
              </div>
            </div>
          )}
          {login.login.password && (
            <div className="kv">
              <SecretValue value={login.login.password} />
            </div>
          )}
          {login.login.totp && (
            <div className="kv">
              <div className="kv-body">
                <div className="kv-label">Код 2FA</div>
                <div className="kv-value">
                  <TotpCode totp={login.login.totp} />
                </div>
              </div>
              <div className="kv-actions">
                <CopyTotpButton totp={login.login.totp} />
              </div>
            </div>
          )}
        </div>
      )}

      {item.type === 'ssh' && <SshKeySection ssh={item.ssh} />}

      {login && login.login.passkeys.length > 0 && (
        <div className="section">
          <div className="section-title">Passkeys</div>
          {login.login.passkeys.map((p) => (
            <div className="kv" key={p.credentialId}>
              <KeyRound size={18} className="faint" />
              <div className="kv-body">
                <div className="kv-value">{p.userName || p.userDisplayName || 'Без имени'}</div>
                <div className="kv-label">
                  {p.rpId} · создан {formatDate(p.createdAt)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {login && login.login.uris.length > 0 && (
        <div className="section">
          <div className="section-title">Сайты</div>
          {login.login.uris.map((u, i) => {
            const url = parseWebUrl(u.uri);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: URIs have no identity of their own
              <div className="kv" key={i}>
                <div className="kv-body">
                  <div className="kv-value ellipsis" title={u.uri}>
                    {url ? displayHost(u.uri) : u.uri}
                  </div>
                  {url && <div className="kv-label ellipsis">{u.uri}</div>}
                </div>
                <div className="kv-actions">
                  {url && (
                    <IconButton label="Открыть" small onClick={() => platform.openUrl(url.href)}>
                      <ExternalLink size={16} />
                    </IconButton>
                  )}
                  <CopyButton value={u.uri} what="Адрес" sensitive={false} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {item.fields.length > 0 && (
        <div className="section">
          <div className="section-title">Поля</div>
          {item.fields.map((f, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fields may share names
            <div className="kv" key={i}>
              {f.hidden ? (
                <HiddenField name={f.name} value={f.value} />
              ) : (
                <>
                  <div className="kv-body">
                    <div className="kv-label">{f.name}</div>
                    <div className="kv-value">{f.value}</div>
                  </div>
                  <div className="kv-actions">
                    <CopyButton value={f.value} what={f.name || 'Поле'} sensitive={false} />
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {item.notes && (
        <div className="section">
          <div className="section-title">Заметки</div>
          <div className="kv">
            <div className="kv-body notes">{item.notes}</div>
            <div className="kv-actions">
              <CopyButton value={item.notes} what="Заметка" />
            </div>
          </div>
        </div>
      )}

      {login && login.passwordHistory.length > 0 && (
        <div className="section">
          <button type="button" className="kv row" onClick={() => setShowHistory((s) => !s)}>
            <History size={16} className="faint" />
            <span className="grow">История паролей ({login.passwordHistory.length})</span>
          </button>
          {showHistory &&
            login.passwordHistory.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: history entries may repeat
              <div className="kv" key={i}>
                <div className="kv-body">
                  <div className="kv-value secret">{h.password}</div>
                  <div className="kv-label">заменён {formatDate(h.changedAt)}</div>
                </div>
                <div className="kv-actions">
                  <CopyButton value={h.password} what="Старый пароль" />
                </div>
              </div>
            ))}
        </div>
      )}

      <div className="row-flex">
        <div className="meta grow">
          <span>Изменено: {formatDate(item.updatedAt)}</span>
          <span>Создано: {formatDate(item.createdAt)}</span>
        </div>
        {!item.trashedAt && (
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash2 size={14} />}
            onClick={() =>
              run(async () => {
                await vault.trash(entry.id);
                props.onDeleted?.();
              }, 'Перемещено в корзину')
            }
          >
            В корзину
          </Button>
        )}
      </div>

      {confirm === 'delete' && (
        <ConfirmDialog
          title="Удалить навсегда?"
          confirmLabel="Удалить"
          danger
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            await vault.remove(entry.id);
            props.onDeleted?.();
            toast('Удалено');
          }}
        >
          «{item.name || 'Без названия'}» будет удалена на всех устройствах. Это нельзя отменить.
        </ConfirmDialog>
      )}
    </div>
  );
}

function HiddenField({ name, value }: { name: string; value: string }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <div className="kv-body">
        <div className="kv-label">{name}</div>
        <div className="kv-value secret">{shown ? value : '•'.repeat(Math.min(value.length, 16))}</div>
      </div>
      <div className="kv-actions">
        <IconButton label={shown ? 'Скрыть' : 'Показать'} small onClick={() => setShown((s) => !s)}>
          {shown ? <EyeOff size={16} /> : <Eye size={16} />}
        </IconButton>
        <CopyButton value={value} what={name || 'Поле'} />
      </div>
    </>
  );
}

function SshKeySection({ ssh }: { ssh: SshKeyItem['ssh'] }) {
  const platform = usePlatform();
  const toast = useToast();
  const [shown, setShown] = useState(false);
  const label = sshKeyLabel(ssh.publicKey);
  const file = sshKeyFileName(ssh.publicKey);
  const download = (name: string, content: string) =>
    platform.download(name, content, 'application/octet-stream');
  return (
    <div className="section">
      {ssh.publicKey && (
        <div className="kv">
          <div className="kv-body">
            <div className="kv-label">Открытый ключ{label ? ` · ${label}` : ''}</div>
            <div className="kv-value key-text">{ssh.publicKey}</div>
          </div>
          <div className="kv-actions">
            <IconButton
              label="Скачать открытый ключ"
              small
              onClick={() => download(`${file}.pub`, `${ssh.publicKey}\n`)}
            >
              <Download size={16} />
            </IconButton>
            <CopyButton value={ssh.publicKey} what="Открытый ключ" sensitive={false} />
          </div>
        </div>
      )}
      {ssh.fingerprint && (
        <div className="kv">
          <div className="kv-body">
            <div className="kv-label">Отпечаток</div>
            <div className="kv-value key-text">{ssh.fingerprint}</div>
          </div>
          <div className="kv-actions">
            <CopyButton value={ssh.fingerprint} what="Отпечаток" sensitive={false} />
          </div>
        </div>
      )}
      <div className="kv">
        <div className="kv-body">
          <div className="kv-label">Приватный ключ</div>
          <div className="kv-value key-text key-file">{shown ? ssh.privateKey : '•'.repeat(16)}</div>
        </div>
        <div className="kv-actions">
          <IconButton label={shown ? 'Скрыть' : 'Показать'} small onClick={() => setShown((s) => !s)}>
            {shown ? <EyeOff size={16} /> : <Eye size={16} />}
          </IconButton>
          <IconButton
            label="Скачать приватный ключ"
            small
            onClick={() => {
              download(file, ssh.privateKey);
              toast(`Перед использованием: chmod 600 ${file}`);
            }}
          >
            <Download size={16} />
          </IconButton>
          <CopyButton value={ssh.privateKey} what="Приватный ключ" />
        </div>
      </div>
      {ssh.passphrase && (
        <div className="kv">
          <HiddenField name="Парольная фраза" value={ssh.passphrase} />
        </div>
      )}
    </div>
  );
}
