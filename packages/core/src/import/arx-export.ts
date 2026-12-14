/**
 * Vault export and its re-import.
 *
 * - `arx-json`: plaintext JSON of every item, passkey private keys included. For moving between servers.
 * - `arx-encrypted`: the same document encrypted under a password chosen at export time (Argon2id +
 *   AES-256-GCM, independent of the account keys), safe to keep as a backup file.
 * - CSV in Chrome's format, logins only, for moving to another password manager.
 */
import { DEFAULT_KDF, KdfParams } from '@arx/shared';
import { z } from 'zod';
import { fromB64Url, randomBytes, toB64Url } from '../crypto/bytes.ts';
import { deriveMasterKey } from '../crypto/kdf.ts';
import { SymmetricKey } from '../crypto/symmetric.ts';
import { toCsv } from '../csv.ts';
import { isLogin, type VaultEntry, VaultItem } from '../vault/items.ts';

const EXPORT_AAD = 'arx/v1/export';

const PlainExport = z.object({
  format: z.literal('arx-json'),
  version: z.literal(1),
  exportedAt: z.string(),
  items: z.array(z.object({ id: z.string(), item: VaultItem })),
});

const EncryptedExport = z.object({
  format: z.literal('arx-encrypted'),
  version: z.literal(1),
  exportedAt: z.string(),
  kdf: KdfParams,
  salt: z.string(),
  data: z.string(),
});

export class ExportPasswordError extends Error {
  constructor() {
    super('wrong export password');
    this.name = 'ExportPasswordError';
  }
}

function plainDocument(entries: readonly VaultEntry[]) {
  return {
    format: 'arx-json' as const,
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    items: entries.map((e) => ({ id: e.id, item: e.item })),
  };
}

export function exportPlainJson(entries: readonly VaultEntry[]): string {
  return JSON.stringify(plainDocument(entries), null, 2);
}

async function exportKey(password: string, salt: Uint8Array, kdf: KdfParams): Promise<SymmetricKey> {
  const raw = await deriveMasterKey(password, salt, kdf);
  try {
    return await SymmetricKey.import(raw);
  } finally {
    raw.fill(0);
  }
}

export async function exportEncryptedJson(entries: readonly VaultEntry[], password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await exportKey(password, salt, DEFAULT_KDF);
  const data = await key.encryptJson(plainDocument(entries), EXPORT_AAD);
  return JSON.stringify(
    {
      format: 'arx-encrypted',
      version: 1,
      exportedAt: new Date().toISOString(),
      kdf: DEFAULT_KDF,
      salt: toB64Url(salt),
      data,
    },
    null,
    2,
  );
}

export function exportChromeCsv(entries: readonly VaultEntry[]): string {
  const rows = [['name', 'url', 'username', 'password', 'note']];
  for (const entry of entries) {
    if (!isLogin(entry) || entry.item.trashedAt) continue;
    const { name, notes, login } = entry.item;
    rows.push([name, login.uris[0]?.uri ?? '', login.username, login.password, notes]);
  }
  return toCsv(rows);
}

export function detectArxExport(text: string): 'arx-json' | 'arx-encrypted' | null {
  try {
    const doc = JSON.parse(text) as { format?: unknown };
    return doc.format === 'arx-json' || doc.format === 'arx-encrypted' ? doc.format : null;
  } catch {
    return null;
  }
}

/** Items of an Arx export (ids are not kept: the import creates new items). */
export async function readArxExport(text: string, password?: string): Promise<VaultItem[]> {
  const json: unknown = JSON.parse(text);
  const encrypted = EncryptedExport.safeParse(json);
  if (encrypted.success) {
    if (!password) throw new ExportPasswordError();
    const key = await exportKey(password, fromB64Url(encrypted.data.salt), encrypted.data.kdf);
    let inner: unknown;
    try {
      inner = await key.decryptJson(encrypted.data.data, EXPORT_AAD);
    } catch {
      throw new ExportPasswordError();
    }
    return PlainExport.parse(inner).items.map((i) => i.item);
  }
  return PlainExport.parse(json).items.map((i) => i.item);
}
