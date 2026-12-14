import { describe, expect, test } from 'bun:test';
import {
  CsvImportError,
  detectArxExport,
  ExportPasswordError,
  exportChromeCsv,
  exportEncryptedJson,
  exportPlainJson,
  type LoginItem,
  newLogin,
  parseCsv,
  previewCsvImport,
  readArxExport,
  type VaultEntry,
} from '../src/index.ts';

const CHROME = [
  'name,url,username,password,note',
  'example.com,https://example.com/login,alice,"pa,ss""word",',
  'accounts.google.com,https://accounts.google.com/,bob@gmail.com,hunter2,"line one',
  'line two"',
  ',https://www.github.com/session,carol,gh-secret,',
  'example.com,https://example.com/login,alice,"pa,ss""word",',
  ',,,,',
  'android,android://hash@com.example.app/,dave,apppw,',
].join('\r\n');

describe('csv', () => {
  test('parses quotes, escaped quotes and line breaks', () => {
    const rows = parseCsv('a,"b,c","d""e"\n"multi\nline",x,\n');
    expect(rows).toEqual([
      ['a', 'b,c', 'd"e'],
      ['multi\nline', 'x', ''],
    ]);
  });

  test('strips a BOM', () => {
    expect(parseCsv('﻿name,url\n')).toEqual([['name', 'url']]);
  });
});

describe('chrome import', () => {
  test('maps rows to login items, drops empties and duplicates', () => {
    const preview = previewCsvImport(CHROME, []);
    expect(preview.format).toBe('chrome');
    expect(preview.duplicates).toBe(1);
    expect(preview.empty).toBe(1);
    const items = preview.items as LoginItem[];
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      name: 'example.com',
      login: { username: 'alice', password: 'pa,ss"word', uris: [{ uri: 'https://example.com/login' }] },
    });
    expect(items[1]?.notes).toBe('line one\r\nline two');
    expect(items[2]?.name).toBe('github.com');
    expect(items[3]?.login.uris[0]?.uri).toBe('android://hash@com.example.app/');
  });

  test('sibling subdomains are separate logins, even with the same password', () => {
    const csv = [
      'name,url,username,password,note',
      'app.example.dev,https://app.example.dev/,alice,same,Autosaved on https://app.example.dev/',
      'app-test.example.dev,https://app-test.example.dev/,alice,same,Autosaved on https://app-test.example.dev/',
      'example.dev,https://www.example.dev/,alice,same,',
      'example.dev,https://example.dev/login,alice,same,',
    ].join('\n');
    const preview = previewCsvImport(csv, []);
    expect(preview.items.map((i) => (i as LoginItem).login.uris[0]?.uri)).toEqual([
      'https://app.example.dev/',
      'https://app-test.example.dev/',
      'https://www.example.dev/',
    ]);
    expect(preview.duplicates).toBe(1);
  });

  test('a repeated row keeps its own note on the first one', () => {
    const csv = [
      'name,url,username,password,note',
      'x.com,https://x.com/,amy,pw,first',
      'x.com,https://x.com/i/flow/login,amy,pw,second',
      'x.com,https://x.com/,amy,pw,first',
    ].join('\n');
    const preview = previewCsvImport(csv, []);
    expect(preview.items).toHaveLength(1);
    expect(preview.items[0]?.notes).toBe('first\n\nsecond');
    expect(preview.duplicates).toBe(2);
  });

  test('skips logins the vault already has', () => {
    const existing: VaultEntry[] = [
      {
        id: 'x',
        revision: 1,
        item: newLogin({
          name: 'Ex',
          login: { username: 'alice', password: 'pa,ss"word', uris: [{ uri: 'https://www.example.com' }] },
        }),
      },
    ];
    const preview = previewCsvImport(CHROME, existing);
    expect(preview.duplicates).toBe(2);
    expect(preview.items).toHaveLength(3);
  });

  test('reads Bitwarden CSV with TOTP and notes', () => {
    const csv =
      'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n,1,login,Site,n,,0,https://site.io,u,p,JBSWY3DPEHPK3PXP\n,,note,Secret note,body,,0,,,,\n';
    const preview = previewCsvImport(csv, []);
    expect(preview.format).toBe('bitwarden');
    expect(preview.items).toHaveLength(2);
    expect(preview.items[0]).toMatchObject({
      type: 'login',
      favorite: true,
      login: { totp: 'JBSWY3DPEHPK3PXP' },
    });
    expect(preview.items[1]).toMatchObject({ type: 'note', name: 'Secret note', notes: 'body' });
  });

  test('refuses a file without a password column', () => {
    expect(() => previewCsvImport('a,b\n1,2\n', [])).toThrow(CsvImportError);
  });
});

describe('arx export', () => {
  const entries: VaultEntry[] = [
    {
      id: 'a',
      revision: 1,
      item: newLogin({
        name: 'A',
        login: { username: 'u', password: 'p', uris: [{ uri: 'https://a.com' }] },
      }),
    },
  ];

  test('plain JSON round trip', async () => {
    const text = exportPlainJson(entries);
    expect(detectArxExport(text)).toBe('arx-json');
    expect(await readArxExport(text)).toEqual([entries[0]?.item as LoginItem]);
  });

  test('encrypted JSON needs the right password', async () => {
    const text = await exportEncryptedJson(entries, 'backup-pass');
    expect(text).not.toContain('"p"');
    expect(detectArxExport(text)).toBe('arx-encrypted');
    await expect(readArxExport(text, 'nope')).rejects.toBeInstanceOf(ExportPasswordError);
    expect(await readArxExport(text, 'backup-pass')).toHaveLength(1);
  });

  test('chrome CSV export re-imports', () => {
    const csv = exportChromeCsv(entries);
    expect(previewCsvImport(csv, []).items).toHaveLength(1);
  });
});
