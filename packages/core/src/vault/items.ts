/**
 * The plaintext shape of a vault item, as it exists only inside a client after decryption.
 * The whole item (type included) is one encrypted JSON document; the server sees none of it.
 *
 * Objects are loose: fields written by a newer client survive a save by an older one.
 */
import { z } from 'zod';

export const UriMatchSchema = z.enum(['domain', 'host', 'startsWith', 'exact', 'never']);

export const ItemUri = z.looseObject({
  uri: z.string().max(4096),
  match: UriMatchSchema.optional(),
});
export type ItemUri = z.infer<typeof ItemUri>;

/** A WebAuthn credential that Arx itself created and acts as the authenticator for. */
export const Passkey = z.looseObject({
  /** base64url */
  credentialId: z.string(),
  rpId: z.string(),
  rpName: z.string().default(''),
  /** base64url of the RP's user handle (`user.id`). */
  userHandle: z.string(),
  userName: z.string().default(''),
  userDisplayName: z.string().default(''),
  /** base64url PKCS#8 of the P-256 private key. */
  privateKey: z.string(),
  algorithm: z.literal(-7),
  counter: z.number().int().nonnegative().default(0),
  discoverable: z.boolean().default(true),
  createdAt: z.string(),
});
export type Passkey = z.infer<typeof Passkey>;

export const CustomField = z.looseObject({
  name: z.string(),
  value: z.string(),
  hidden: z.boolean().default(false),
});
export type CustomField = z.infer<typeof CustomField>;

export const PasswordHistoryEntry = z.looseObject({
  password: z.string(),
  changedAt: z.string(),
});

const common = {
  name: z.string().max(1000),
  notes: z.string().max(200_000).default(''),
  favorite: z.boolean().default(false),
  folderId: z.string().nullable().default(null),
  fields: z.array(CustomField).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Set while the item is in the trash. */
  trashedAt: z.string().nullable().default(null),
};

export const LoginItem = z.looseObject({
  type: z.literal('login'),
  ...common,
  login: z.looseObject({
    username: z.string().default(''),
    password: z.string().default(''),
    uris: z.array(ItemUri).default([]),
    /** otpauth:// URI, steam:// value or bare base32 secret; empty when the login has no 2FA. */
    totp: z.string().default(''),
    passkeys: z.array(Passkey).default([]),
  }),
  passwordHistory: z.array(PasswordHistoryEntry).default([]),
});
export type LoginItem = z.infer<typeof LoginItem>;

export const NoteItem = z.looseObject({
  type: z.literal('note'),
  ...common,
});
export type NoteItem = z.infer<typeof NoteItem>;

export const SshKeyItem = z.looseObject({
  type: z.literal('ssh'),
  ...common,
  ssh: z.looseObject({
    /** The key file as text, whatever its format; may itself be under `passphrase`. */
    privateKey: z.string().max(64_000).default(''),
    /** One `authorized_keys` line; empty when it cannot be read from `privateKey` and nobody gave it. */
    publicKey: z.string().max(16_000).default(''),
    /** `SHA256:…` of `publicKey`, kept for lists and search. */
    fingerprint: z.string().default(''),
    passphrase: z.string().default(''),
  }),
});
export type SshKeyItem = z.infer<typeof SshKeyItem>;

export const ServerItem = z.looseObject({
  type: z.literal('server'),
  ...common,
  server: z.looseObject({
    /** Hostname or IP address. */
    host: z.string().max(253).default(''),
    port: z.number().int().min(1).max(65535).default(22),
    /** The account on the server. */
    username: z.string().default(''),
    /** That account's password: what `sudo` asks for. */
    password: z.string().default(''),
    /** Id of an SSH key item (type 'ssh') used to log in to this server; null when none is linked. */
    sshKeyId: z.string().nullable().default(null),
  }),
  passwordHistory: z.array(PasswordHistoryEntry).default([]),
});
export type ServerItem = z.infer<typeof ServerItem>;

export const FolderItem = z.looseObject({
  type: z.literal('folder'),
  name: z.string().max(1000),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FolderItem = z.infer<typeof FolderItem>;

export const VaultItem = z.discriminatedUnion('type', [
  LoginItem,
  NoteItem,
  SshKeyItem,
  ServerItem,
  FolderItem,
]);
export type VaultItem = z.infer<typeof VaultItem>;
export type ItemType = VaultItem['type'];
/** Everything the item editor works on: folders have their own dialog. */
export type EditableItem = LoginItem | NoteItem | SshKeyItem | ServerItem;

/** A decrypted item together with its server identity. */
export interface VaultEntry<T extends VaultItem = VaultItem> {
  id: string;
  revision: number;
  item: T;
}

export function isLogin(entry: VaultEntry): entry is VaultEntry<LoginItem> {
  return entry.item.type === 'login';
}

export function isSshKey(entry: VaultEntry): entry is VaultEntry<SshKeyItem> {
  return entry.item.type === 'ssh';
}

export function isServer(entry: VaultEntry): entry is VaultEntry<ServerItem> {
  return entry.item.type === 'server';
}

export function isFolder(entry: VaultEntry): entry is VaultEntry<FolderItem> {
  return entry.item.type === 'folder';
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newLogin(
  fields: Partial<Omit<LoginItem, 'type' | 'login'>> & {
    login?: Partial<LoginItem['login']>;
  },
): LoginItem {
  const now = nowIso();
  const { login, ...rest } = fields;
  return LoginItem.parse({
    type: 'login',
    name: '',
    createdAt: now,
    updatedAt: now,
    ...rest,
    login: { ...login },
  });
}

export function newNote(fields: Partial<Omit<NoteItem, 'type'>>): NoteItem {
  const now = nowIso();
  return NoteItem.parse({ type: 'note', name: '', createdAt: now, updatedAt: now, ...fields });
}

export function newSshKey(
  fields: Partial<Omit<SshKeyItem, 'type' | 'ssh'>> & { ssh?: Partial<SshKeyItem['ssh']> },
): SshKeyItem {
  const now = nowIso();
  const { ssh, ...rest } = fields;
  return SshKeyItem.parse({
    type: 'ssh',
    name: '',
    createdAt: now,
    updatedAt: now,
    ...rest,
    ssh: { ...ssh },
  });
}

export function newServer(
  fields: Partial<Omit<ServerItem, 'type' | 'server'>> & { server?: Partial<ServerItem['server']> },
): ServerItem {
  const now = nowIso();
  const { server, ...rest } = fields;
  return ServerItem.parse({
    type: 'server',
    name: '',
    createdAt: now,
    updatedAt: now,
    ...rest,
    server: { ...server },
  });
}

export function newFolder(name: string): FolderItem {
  const now = nowIso();
  return FolderItem.parse({ type: 'folder', name, createdAt: now, updatedAt: now });
}

/**
 * Items refer to each other by id: an item to its folder, a server to its SSH key. Items brought in from a
 * file get new ids, so the links among them move to the new ids (`oldIds` and `newIds` go in the order of
 * `items`). A link to an id that is not among `oldIds` stays as it is.
 */
export function relinkItems(
  items: readonly VaultItem[],
  oldIds: readonly string[],
  newIds: readonly string[],
): VaultItem[] {
  const moved = new Map<string, string>();
  for (const [i, id] of oldIds.entries()) {
    const next = newIds[i];
    if (next) moved.set(id, next);
  }
  const follow = (id: string | null) => (id === null ? null : (moved.get(id) ?? id));
  return items.map((item): VaultItem => {
    if (item.type === 'folder') return item;
    if (item.type !== 'server') return { ...item, folderId: follow(item.folderId) };
    return {
      ...item,
      folderId: follow(item.folderId),
      server: { ...item.server, sshKeyId: follow(item.server.sshKeyId) },
    };
  });
}

/** The password an item keeps a history of. */
function trackedPassword(item: LoginItem | ServerItem): string {
  return item.type === 'login' ? item.login.password : item.server.password;
}

/**
 * Records the old password (a login's, or a server account's) in the history when it changes. Keeps the
 * last 10.
 */
export function withPasswordChange<T extends LoginItem | ServerItem>(
  before: LoginItem | ServerItem | null,
  after: T,
): T {
  const old = before && before.type === after.type ? trackedPassword(before) : '';
  if (!old || old === trackedPassword(after)) return after;
  const history = [{ password: old, changedAt: nowIso() }, ...after.passwordHistory].slice(0, 10);
  return { ...after, passwordHistory: history };
}
