/**
 * Password CSV import. The primary source is Google Chrome (`chrome://password-manager/settings` →
 * "Export passwords": `name,url,username,password,note`); the same column mapping also reads exports of
 * Edge, Firefox, Safari and Bitwarden, which differ only in header names.
 */
import { parseCsv } from '../csv.ts';
import { displayHost, normalizeUri, parseWebUrl } from '../domain.ts';
import {
  isLogin,
  type LoginItem,
  type NoteItem,
  newLogin,
  newNote,
  type VaultEntry,
} from '../vault/items.ts';

export interface ImportRow {
  type: 'login' | 'note';
  name: string;
  url: string;
  username: string;
  password: string;
  notes: string;
  totp: string;
  favorite: boolean;
}

export interface CsvImportPreview {
  /** Items ready to be stored. */
  items: (LoginItem | NoteItem)[];
  /**
   * Rows repeating a login the vault already has, or an earlier row of the file: the same host (`www.`
   * aside), username and password. An earlier row keeps the repeat's note if it differs.
   */
  duplicates: number;
  /** Rows without anything worth importing. */
  empty: number;
  format: 'chrome' | 'firefox' | 'safari' | 'bitwarden' | 'generic';
}

export class CsvImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvImportError';
  }
}

const COLUMNS: Record<keyof Omit<ImportRow, 'type' | 'favorite'> | 'type' | 'favorite', string[]> = {
  name: ['name', 'title'],
  url: ['url', 'login_uri', 'website', 'uri'],
  username: ['username', 'login_username', 'login', 'email'],
  password: ['password', 'login_password'],
  notes: ['note', 'notes', 'extra'],
  totp: ['otpauth', 'login_totp', 'totp'],
  type: ['type'],
  favorite: ['favorite'],
};

function detectFormat(header: string[]): CsvImportPreview['format'] {
  const h = header.join(',');
  if (h === 'name,url,username,password,note' || h === 'name,url,username,password') return 'chrome';
  if (h.startsWith('url,username,password,httprealm')) return 'firefox';
  if (h.startsWith('title,url,username,password')) return 'safari';
  if (h.includes('login_uri') && h.includes('login_password')) return 'bitwarden';
  return 'generic';
}

export function parsePasswordCsv(text: string): { rows: ImportRow[]; format: CsvImportPreview['format'] } {
  const table = parseCsv(text);
  const header = table[0]?.map((h) => h.trim().toLowerCase());
  if (!header) throw new CsvImportError('Файл пустой');
  const index = Object.fromEntries(
    Object.entries(COLUMNS).map(([key, names]) => [key, header.findIndex((h) => names.includes(h))]),
  ) as Record<keyof typeof COLUMNS, number>;
  if (index.password < 0 && index.notes < 0) {
    throw new CsvImportError('Не найден столбец password: это не экспорт паролей');
  }
  const cell = (row: string[], key: keyof typeof COLUMNS) => {
    const i = index[key];
    return i >= 0 ? (row[i] ?? '').trim() : '';
  };
  const rows = table.slice(1).map(
    (row): ImportRow => ({
      type: cell(row, 'type').toLowerCase() === 'note' ? 'note' : 'login',
      name: cell(row, 'name'),
      url: cell(row, 'url'),
      username: cell(row, 'username'),
      // Passwords keep their whitespace: it may be part of the secret.
      password: index.password >= 0 ? (row[index.password] ?? '') : '',
      notes: index.notes >= 0 ? (row[index.notes] ?? '') : '',
      totp: cell(row, 'totp'),
      favorite: cell(row, 'favorite') === '1',
    }),
  );
  return { rows, format: detectFormat(header) };
}

/**
 * The same login: one host, username and password. Not the registrable domain: Chrome keeps one entry per
 * site, and sibling subdomains (`app.example.com`, `app-test.example.com`) often share a password while
 * being separate accounts.
 */
function dedupeKey(url: string, username: string, password: string): string {
  const parsed = parseWebUrl(url);
  const site = parsed ? parsed.host.replace(/^www\./, '') : url.trim().toLowerCase();
  return JSON.stringify([site, username, password]);
}

/** Turns a CSV export into items, skipping logins the vault (or the file itself) already has. */
export function previewCsvImport(text: string, existing: readonly VaultEntry[]): CsvImportPreview {
  const { rows, format } = parsePasswordCsv(text);
  const seen = new Set<string>();
  for (const entry of existing) {
    if (!isLogin(entry) || entry.item.trashedAt) continue;
    const { username, password, uris } = entry.item.login;
    for (const { uri } of uris.length ? uris : [{ uri: '' }]) seen.add(dedupeKey(uri, username, password));
  }

  const items: (LoginItem | NoteItem)[] = [];
  /** Logins taken from this file, by key: a repeated row may still carry a note worth keeping. */
  const fromFile = new Map<string, LoginItem>();
  let duplicates = 0;
  let empty = 0;
  for (const row of rows) {
    if (row.type === 'note') {
      if (!row.notes && !row.name) {
        empty++;
        continue;
      }
      items.push(newNote({ name: row.name || 'Заметка', notes: row.notes, favorite: row.favorite }));
      continue;
    }
    if (!row.password && !row.username && !row.totp) {
      empty++;
      continue;
    }
    const key = dedupeKey(row.url, row.username, row.password);
    if (seen.has(key)) {
      duplicates++;
      const kept = fromFile.get(key);
      const note = row.notes.trim();
      if (kept && note && !kept.notes.includes(note))
        kept.notes = kept.notes ? `${kept.notes}\n\n${note}` : note;
      continue;
    }
    seen.add(key);
    const uri = row.url && !row.url.startsWith('android://') ? normalizeUri(row.url) : row.url;
    const item = newLogin({
      name: row.name || (row.url ? displayHost(row.url) : row.username) || 'Без названия',
      notes: row.notes,
      favorite: row.favorite,
      login: {
        username: row.username,
        password: row.password,
        uris: uri ? [{ uri }] : [],
        totp: row.totp,
      },
    });
    fromFile.set(key, item);
    items.push(item);
  }
  return { items, duplicates, empty, format };
}
