import {
  type CustomField,
  type EditableItem,
  finalizeSshKey,
  generatePassword,
  generateSshKey,
  type ItemUri,
  isSshKey,
  isValidTotp,
  type LoginItem,
  linkedSshKey,
  newLogin,
  newNote,
  newServer,
  newSshKey,
  normalizeUri,
  parseSshPort,
  publicKeyFromPrivate,
  type ServerItem,
  type SshKeyItem,
  type SshKeyProblem,
  sshKeyLabel,
  sshKeyProblem,
  type UriMatch,
  type VaultEntry,
  withPasswordChange,
} from '@arx/core';
import {
  Dices,
  Eye,
  EyeOff,
  FileUp,
  ImageUp,
  KeyRound,
  Plus,
  RefreshCw,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { usePlatform, useSnapshot, useVault } from '../context.tsx';
import { describeError } from '../errors.ts';
import { decodeQrFromImage } from '../qr.ts';
import { GeneratorModal } from './Generator.tsx';
import {
  Button,
  Checkbox,
  ErrorAlert,
  Field,
  IconButton,
  PasswordInput,
  Select,
  StrengthMeter,
  TextArea,
  TextInput,
  useAction,
  useToast,
} from './primitives.tsx';

const MATCH_LABELS: Record<UriMatch, string> = {
  domain: 'Домен',
  host: 'Хост',
  startsWith: 'Начало URL',
  exact: 'Точный URL',
  never: 'Не подставлять',
};

const TAB_LABELS: Record<EditableItem['type'], string> = {
  login: 'Логин',
  note: 'Заметка',
  ssh: 'SSH-ключ',
  server: 'Сервер',
};

const NAME_PLACEHOLDERS: Record<EditableItem['type'], string> = {
  login: 'Например, GitHub',
  note: 'Название заметки',
  ssh: 'Например, рабочий сервер',
  server: 'Например, prod-web-1',
};

const SSH_PROBLEMS: Record<SshKeyProblem, string> = {
  'private-missing': 'Вставьте приватный ключ или создайте новый',
  'private-is-public': 'Это открытый ключ, а здесь нужен приватный',
  'private-invalid': 'Не похоже на приватный SSH-ключ',
  'public-invalid': 'Не похоже на открытый SSH-ключ',
  'public-mismatch': 'Открытый ключ не подходит к этому приватному',
};

/** A key file is a few kilobytes; anything larger than the item's schema allows was picked by mistake. */
const SSH_PRIVATE_KEY_MAX = 64_000;
const SSH_PUBLIC_KEY_MAX = 16_000;

type Draft = EditableItem;

export interface EditorProps {
  /** Existing entry to edit; omit to create. */
  entry?: VaultEntry<Draft>;
  /** Initial values for a new item (type, URL of the current tab...). */
  initial?: Draft;
  onSaved: (entry: VaultEntry) => void;
  onCancel: () => void;
  /** Extra controls for the 2FA field (the extension adds "scan the QR on this page"). */
  totpExtra?: (setTotp: (value: string) => void) => ReactNode;
}

export function ItemEditor(props: EditorProps) {
  const vault = useVault();
  const snapshot = useSnapshot();
  const toast = useToast();
  const [draft, setDraft] = useState<Draft>(() =>
    structuredClone(props.entry?.item ?? props.initial ?? newLogin({})),
  );
  const [generator, setGenerator] = useState(false);
  // The port is typed as text: while it is being edited it may be empty or not a number yet.
  const [portText, setPortText] = useState(() => String(draft.type === 'server' ? draft.server.port : 22));
  const [triedSave, setTriedSave] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const folders = snapshot.entries.filter((e) => e.item.type === 'folder');

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }) as Draft);
  const setLogin = (patch: Partial<LoginItem['login']>) =>
    setDraft((d) => (d.type === 'login' ? { ...d, login: { ...d.login, ...patch } } : d));

  const setSsh = (patch: Partial<SshKeyItem['ssh']>) =>
    setDraft((d) => (d.type === 'ssh' ? { ...d, ssh: { ...d.ssh, ...patch } } : d));

  const setServer = (patch: Partial<ServerItem['server']>) =>
    setDraft((d) => (d.type === 'server' ? { ...d, server: { ...d.server, ...patch } } : d));

  /** The password field of the item being edited: a login's, or a server account's. */
  const setPassword = (password: string) => {
    setLogin({ password });
    setServer({ password });
  };

  const totpInvalid =
    draft.type === 'login' && draft.login.totp.trim() !== '' && !isValidTotp(draft.login.totp);
  const nameMissing = !draft.name.trim();
  const sshProblem = draft.type === 'ssh' ? sshKeyProblem(draft.ssh) : null;
  const port = draft.type === 'server' ? parseSshPort(portText) : null;
  const hostProblem =
    draft.type !== 'server'
      ? null
      : !draft.server.host.trim()
        ? 'Укажите адрес сервера'
        : /\s/.test(draft.server.host.trim())
          ? 'В адресе не должно быть пробелов'
          : null;
  const portProblem = draft.type === 'server' && port === null ? 'Порт — число от 1 до 65535' : null;

  const save = useAction(async () => {
    setTriedSave(true);
    if (nameMissing || totpInvalid || sshProblem || hostProblem || portProblem) return undefined;
    let item: Draft = { ...draft, name: draft.name.trim() };
    if (item.type === 'login') {
      const uris = item.login.uris
        .map((u) => ({ ...u, uri: normalizeUri(u.uri) }))
        .filter((u) => u.uri !== '');
      item = { ...item, login: { ...item.login, uris, totp: item.login.totp.trim() } };
      const before = props.entry?.item.type === 'login' ? props.entry.item : null;
      item = withPasswordChange(before, item);
    }
    if (item.type === 'ssh') item = { ...item, ssh: await finalizeSshKey(item.ssh) };
    if (item.type === 'server') {
      const { host, username } = item.server;
      const server = { ...item.server, host: host.trim(), username: username.trim(), port: port ?? 22 };
      const before = props.entry?.item.type === 'server' ? props.entry.item : null;
      item = withPasswordChange(before, { ...item, server });
    }
    const saved = await vault.save(item, props.entry?.id);
    toast(props.entry ? 'Сохранено' : 'Создано');
    props.onSaved(saved);
    return saved;
  });

  const readQr = async (file: File) => {
    try {
      const text = await decodeQrFromImage(file);
      if (!text) toast('QR-код на изображении не найден', { error: true });
      else if (!isValidTotp(text)) toast('Этот QR-код не содержит секрет 2FA', { error: true });
      else {
        setLogin({ totp: text });
        toast('Секрет 2FA добавлен');
      }
    } catch {
      toast('Не удалось прочитать изображение', { error: true });
    }
  };

  return (
    <form
      className="stack-lg"
      onSubmit={(e) => {
        e.preventDefault();
        void save.run();
      }}
    >
      {!props.entry && (
        <div className="tabs" role="tablist">
          {(['login', 'note', 'ssh', 'server'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={draft.type === t}
              className={`tab${draft.type === t ? ' active' : ''}`}
              onClick={() =>
                setDraft((d) => {
                  if (d.type === t) return d;
                  const kept = { name: d.name, notes: d.notes, folderId: d.folderId, favorite: d.favorite };
                  if (t === 'login') return newLogin(kept);
                  if (t === 'server') return newServer(kept);
                  return t === 'note' ? newNote(kept) : newSshKey(kept);
                })
              }
            >
              {TAB_LABELS[t]}
            </button>
          ))}
        </div>
      )}

      <Field label="Название" error={triedSave && nameMissing ? 'Укажите название' : undefined}>
        <TextInput
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          autoFocus={!props.entry}
          placeholder={NAME_PLACEHOLDERS[draft.type]}
          maxLength={1000}
        />
      </Field>

      {draft.type === 'login' && (
        <>
          <Field label="Логин">
            <TextInput
              value={draft.login.username}
              onChange={(e) => setLogin({ username: e.target.value })}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              placeholder="E-mail или имя пользователя"
            />
          </Field>
          <Field label="Пароль">
            <PasswordInput
              value={draft.login.password}
              onChange={(password) => setLogin({ password })}
              autoComplete="new-password"
              extra={
                <>
                  <IconButton
                    label="Сгенерировать"
                    small
                    onClick={() => setLogin({ password: generatePassword() })}
                  >
                    <Dices size={16} />
                  </IconButton>
                  <IconButton label="Генератор" small onClick={() => setGenerator(true)}>
                    <Wand2 size={16} />
                  </IconButton>
                </>
              }
            />
            {draft.login.password && <StrengthMeter password={draft.login.password} />}
          </Field>

          <Field
            label="Секрет 2FA (TOTP)"
            hint="otpauth://… из QR-кода или ключ, который сайт показывает при настройке 2FA"
            error={triedSave && totpInvalid ? 'Не похоже на секрет 2FA' : undefined}
          >
            <div className="row-flex">
              <TextInput
                className="mono grow"
                value={draft.login.totp}
                onChange={(e) => setLogin({ totp: e.target.value })}
                spellCheck={false}
                autoComplete="off"
                placeholder="otpauth://totp/… или JBSW Y3DP …"
              />
              <IconButton label="Из изображения с QR-кодом" onClick={() => fileRef.current?.click()}>
                <ImageUp size={17} />
              </IconButton>
              {props.totpExtra?.((totp) => setLogin({ totp }))}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void readQr(file);
              }}
            />
          </Field>

          <div className="field">
            <span className="label">Сайты</span>
            <div className="stack-sm">
              {draft.login.uris.map((u, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: URIs are edited in place by position
                <div className="uri-row" key={i}>
                  <TextInput
                    className="grow"
                    value={u.uri}
                    placeholder="https://example.com"
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(e) => {
                      const uris = [...draft.login.uris];
                      uris[i] = { ...u, uri: e.target.value };
                      setLogin({ uris });
                    }}
                  />
                  <select
                    className="select"
                    value={u.match ?? 'domain'}
                    title="Как сравнивать с адресом страницы"
                    onChange={(e) => {
                      const uris: ItemUri[] = [...draft.login.uris];
                      uris[i] = { ...u, match: e.target.value as UriMatch };
                      setLogin({ uris });
                    }}
                  >
                    {Object.entries(MATCH_LABELS).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                  <IconButton
                    label="Убрать"
                    small
                    onClick={() => setLogin({ uris: draft.login.uris.filter((_, j) => j !== i) })}
                  >
                    <X size={16} />
                  </IconButton>
                </div>
              ))}
              <div>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Plus size={14} />}
                  onClick={() => setLogin({ uris: [...draft.login.uris, { uri: '' }] })}
                >
                  Добавить сайт
                </Button>
              </div>
            </div>
          </div>

          {draft.login.passkeys.length > 0 && (
            <div className="field">
              <span className="label">Passkeys</span>
              <div className="section">
                {draft.login.passkeys.map((p) => (
                  <div className="kv" key={p.credentialId}>
                    <KeyRound size={17} className="faint" />
                    <div className="kv-body">
                      <div className="kv-value">{p.userName || p.userDisplayName || 'Без имени'}</div>
                      <div className="kv-label">{p.rpId}</div>
                    </div>
                    <IconButton
                      label="Удалить passkey"
                      small
                      onClick={() =>
                        setLogin({
                          passkeys: draft.login.passkeys.filter((x) => x.credentialId !== p.credentialId),
                        })
                      }
                    >
                      <Trash2 size={15} />
                    </IconButton>
                  </div>
                ))}
              </div>
              <div className="field-hint">
                Удалённый passkey перестанет работать на сайте; новый создаётся на самом сайте.
              </div>
            </div>
          )}
        </>
      )}

      {draft.type === 'server' && (
        <ServerFields
          server={draft.server}
          portText={portText}
          hostError={triedSave ? hostProblem : null}
          portError={portProblem}
          onChange={setServer}
          onPortText={setPortText}
          onGenerator={() => setGenerator(true)}
        />
      )}

      {draft.type === 'ssh' && (
        <SshKeyFields
          ssh={draft.ssh}
          name={draft.name}
          problem={sshProblem}
          showMissing={triedSave}
          onChange={setSsh}
        />
      )}

      <Field label="Заметки">
        <TextArea
          value={draft.notes}
          rows={draft.type === 'note' ? 10 : 4}
          onChange={(e) => set({ notes: e.target.value })}
        />
      </Field>

      <CustomFields fields={draft.fields} onChange={(fields) => set({ fields })} />

      <div className="row-flex wrap">
        {folders.length > 0 && (
          <select
            className="select"
            style={{ width: 'auto', minWidth: 160 }}
            value={draft.folderId ?? ''}
            onChange={(e) => set({ folderId: e.target.value || null })}
            aria-label="Папка"
          >
            <option value="">Без папки</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.item.name}
              </option>
            ))}
          </select>
        )}
        <Checkbox checked={draft.favorite} onChange={(favorite) => set({ favorite })}>
          В избранном
        </Checkbox>
      </div>

      <ErrorAlert error={save.error} />

      <div className="row-flex">
        <span className="spacer" />
        <Button onClick={props.onCancel}>Отмена</Button>
        <Button type="submit" variant="primary" busy={save.busy}>
          Сохранить
        </Button>
      </div>

      {generator && <GeneratorModal onUse={setPassword} onClose={() => setGenerator(false)} />}
    </form>
  );
}

function SshKeyFields(props: {
  ssh: SshKeyItem['ssh'];
  /** The item's name: a generated key takes it as its comment. */
  name: string;
  problem: SshKeyProblem | null;
  showMissing: boolean;
  onChange: (patch: Partial<SshKeyItem['ssh']>) => void;
}) {
  const { ssh, onChange, problem } = props;
  const platform = usePlatform();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [revealed, setRevealed] = useState(false);
  const hasKey = ssh.privateKey !== '';
  const derived = hasKey ? publicKeyFromPrivate(ssh.privateKey) : null;
  const label = sshKeyLabel(ssh.publicKey);

  const setPrivateKey = (privateKey: string) => {
    const fromKey = publicKeyFromPrivate(privateKey);
    onChange(fromKey ? { privateKey, publicKey: fromKey } : { privateKey });
  };

  const generate = useAction(async () => {
    const key = await generateSshKey(props.name.trim() || 'arx');
    onChange({ privateKey: key.privateKey, publicKey: key.publicKey, passphrase: '' });
    setRevealed(false);
    toast('Новый ключ создан');
  });

  const readFile = async (file: File) => {
    if (file.size > SSH_PRIVATE_KEY_MAX) {
      toast('Файл слишком большой для SSH-ключа', { error: true });
      return;
    }
    try {
      setPrivateKey(await file.text());
      setRevealed(false);
    } catch (e) {
      toast(describeError(e), { error: true });
    }
  };

  const privateError =
    problem === 'private-missing'
      ? props.showMissing && SSH_PROBLEMS[problem]
      : problem?.startsWith('private-') && SSH_PROBLEMS[problem];
  const publicError = problem?.startsWith('public-') && SSH_PROBLEMS[problem];

  return (
    <>
      <Field label="Приватный ключ" error={privateError || undefined}>
        {hasKey && !revealed ? (
          <div className="key-status">
            <KeyRound size={17} className="faint" />
            <span className="grow">{label ? `Ключ ${label}` : 'Ключ добавлен'}</span>
            <IconButton label="Показать" small onClick={() => setRevealed(true)}>
              <Eye size={16} />
            </IconButton>
            <IconButton
              label="Заменить"
              small
              onClick={() => {
                onChange({ privateKey: '', publicKey: '', fingerprint: '', passphrase: '' });
                setRevealed(false);
              }}
            >
              <RefreshCw size={15} />
            </IconButton>
          </div>
        ) : (
          <div className="stack-sm">
            <div className="key-input">
              <TextArea
                className="mono key-text"
                rows={6}
                value={ssh.privateKey}
                maxLength={SSH_PRIVATE_KEY_MAX}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                onChange={(e) => {
                  // A pasted key hides at once; text typed by hand stays visible while it is being typed.
                  if (!hasKey && e.target.value.length < 32) setRevealed(true);
                  setPrivateKey(e.target.value);
                }}
              />
              {hasKey && (
                <IconButton label="Скрыть" small onClick={() => setRevealed(false)}>
                  <EyeOff size={16} />
                </IconButton>
              )}
            </div>
            {!hasKey && (
              <div className="row-flex wrap">
                <Button
                  size="sm"
                  icon={<Dices size={14} />}
                  busy={generate.busy}
                  onClick={() => void generate.run()}
                >
                  Создать новый (Ed25519)
                </Button>
                {/* A file dialog closes the extension popup and the draft with it. */}
                {platform.kind === 'web' && (
                  <Button size="sm" icon={<FileUp size={14} />} onClick={() => fileRef.current?.click()}>
                    Из файла
                  </Button>
                )}
              </div>
            )}
            <input
              ref={fileRef}
              type="file"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void readFile(file);
              }}
            />
          </div>
        )}
      </Field>
      <ErrorAlert error={generate.error} />

      <Field
        label="Открытый ключ"
        error={publicError || undefined}
        hint={
          derived
            ? 'Прочитан из приватного ключа. Можно поменять комментарий в конце строки.'
            : hasKey
              ? 'Из этого формата ключ не прочитать. Вставьте вывод команды ssh-keygen -y -f <файл ключа>'
              : undefined
        }
      >
        <TextArea
          className="mono key-text"
          rows={3}
          value={ssh.publicKey}
          maxLength={SSH_PUBLIC_KEY_MAX}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          placeholder="ssh-ed25519 AAAA…"
          onChange={(e) => onChange({ publicKey: e.target.value })}
        />
      </Field>

      <Field label="Парольная фраза" hint="Только если приватный ключ ею защищён. Arx не проверяет её.">
        <PasswordInput
          value={ssh.passphrase}
          onChange={(passphrase) => onChange({ passphrase })}
          autoComplete="off"
        />
      </Field>
    </>
  );
}

function ServerFields(props: {
  server: ServerItem['server'];
  portText: string;
  hostError: string | null;
  portError: string | null;
  onChange: (patch: Partial<ServerItem['server']>) => void;
  onPortText: (text: string) => void;
  onGenerator: () => void;
}) {
  const { server, onChange } = props;
  const snapshot = useSnapshot();
  const keys = snapshot.entries.filter(isSshKey).filter((e) => !e.item.trashedAt);
  const link = linkedSshKey(snapshot.entries, server.sshKeyId);
  return (
    <>
      <div className="server-address">
        <Field label="Адрес" error={props.hostError || undefined}>
          <TextInput
            value={server.host}
            onChange={(e) => onChange({ host: e.target.value })}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            maxLength={253}
            placeholder="Имя хоста или IP"
          />
        </Field>
        <Field label="Порт" error={props.portError || undefined}>
          <TextInput
            value={props.portText}
            onChange={(e) => props.onPortText(e.target.value)}
            inputMode="numeric"
            autoComplete="off"
            maxLength={5}
            placeholder="22"
          />
        </Field>
      </div>
      <Field label="Пользователь">
        <TextInput
          value={server.username}
          onChange={(e) => onChange({ username: e.target.value })}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          placeholder="Учётная запись на сервере"
        />
      </Field>
      <Field label="Пароль" hint="Пароль этой учётной записи: его спрашивает sudo.">
        <PasswordInput
          value={server.password}
          onChange={(password) => onChange({ password })}
          autoComplete="new-password"
          extra={
            <>
              <IconButton
                label="Сгенерировать"
                small
                onClick={() => onChange({ password: generatePassword() })}
              >
                <Dices size={16} />
              </IconButton>
              <IconButton label="Генератор" small onClick={props.onGenerator}>
                <Wand2 size={16} />
              </IconButton>
            </>
          }
        />
        {server.password && <StrengthMeter password={server.password} />}
      </Field>
      <Field
        label="SSH-ключ"
        error={
          link.state === 'missing'
            ? 'Привязанный ключ удалён из хранилища. Выберите другой или «Без ключа».'
            : link.state === 'trashed'
              ? 'Привязанный ключ лежит в корзине.'
              : undefined
        }
        hint={
          keys.length === 0
            ? 'В хранилище пока нет SSH-ключей. Добавьте ключ в разделе «SSH-ключи» и выберите его здесь.'
            : 'Ключ, которым входят на этот сервер.'
        }
      >
        <Select
          value={server.sshKeyId ?? ''}
          onChange={(e) => onChange({ sshKeyId: e.target.value || null })}
        >
          <option value="">Без ключа</option>
          {link.state === 'missing' && server.sshKeyId && (
            <option value={server.sshKeyId}>Ключ не найден</option>
          )}
          {link.state === 'trashed' && (
            <option value={link.entry.id}>{link.entry.item.name || 'Без названия'} (в корзине)</option>
          )}
          {keys.map((k) => (
            <option key={k.id} value={k.id}>
              {[k.item.name || 'Без названия', k.item.ssh.fingerprint].filter(Boolean).join(' · ')}
            </option>
          ))}
        </Select>
      </Field>
    </>
  );
}

function CustomFields({ fields, onChange }: { fields: CustomField[]; onChange: (f: CustomField[]) => void }) {
  if (fields.length === 0) {
    return (
      <div>
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus size={14} />}
          onClick={() => onChange([{ name: '', value: '', hidden: false }])}
        >
          Добавить поле
        </Button>
      </div>
    );
  }
  return (
    <div className="field">
      <span className="label">Дополнительные поля</span>
      <div className="stack-sm">
        {fields.map((f, i) => {
          const update = (patch: Partial<CustomField>) =>
            onChange(fields.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: fields are edited in place by position
            <div className="uri-row" key={i}>
              <TextInput
                style={{ width: 130, flex: 'none' }}
                placeholder="Название"
                value={f.name}
                onChange={(e) => update({ name: e.target.value })}
              />
              {f.hidden ? (
                <div className="grow">
                  <PasswordInput
                    value={f.value}
                    onChange={(value) => update({ value })}
                    autoComplete="off"
                    placeholder="Значение"
                  />
                </div>
              ) : (
                <TextInput
                  className="grow"
                  placeholder="Значение"
                  value={f.value}
                  onChange={(e) => update({ value: e.target.value })}
                />
              )}
              <IconButton
                label={f.hidden ? 'Сделать видимым' : 'Сделать скрытым'}
                small
                active={f.hidden}
                onClick={() => update({ hidden: !f.hidden })}
              >
                <KeyRound size={15} />
              </IconButton>
              <IconButton
                label="Убрать поле"
                small
                onClick={() => onChange(fields.filter((_, j) => j !== i))}
              >
                <X size={16} />
              </IconButton>
            </div>
          );
        })}
        <div>
          <Button
            size="sm"
            variant="ghost"
            icon={<Plus size={14} />}
            onClick={() => onChange([...fields, { name: '', value: '', hidden: false }])}
          >
            Добавить поле
          </Button>
        </div>
      </div>
    </div>
  );
}
