/**
 * SSH keys in the web vault, in a real Chromium: create one, take it out as a file and use it with the real
 * `ssh-keygen`; bring in an existing key; see it again after a reload.
 *
 *   bun test e2e/ssh.test.ts            (CHROMIUM=/path/to/chromium to use another binary)
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { type Browser, chromium, type Download, type Page } from 'playwright';

const ROOT = join(import.meta.dir, '..');
const CHROME = process.env.CHROMIUM ?? chromium.executablePath();
const MASTER = 'correct horse battery staple';

let tmp: string;
let server: Subprocess;
let serverUrl: string;
let browser: Browser;
let page: Page;
const errors: string[] = [];

function sshKeygen(...args: string[]): string {
  const run = Bun.spawnSync(['ssh-keygen', ...args], { stderr: 'pipe' });
  if (run.exitCode !== 0) throw new Error(`ssh-keygen ${args.join(' ')}: ${run.stderr.toString()}`);
  return run.stdout.toString();
}

async function save(download: Download, name: string): Promise<string> {
  const path = join(tmp, name);
  await download.saveAs(path);
  chmodSync(path, 0o600);
  return path;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'arx-ssh-'));
  const build = Bun.spawnSync(['bun', join(ROOT, 'apps/web/build.ts')], {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  if (build.exitCode !== 0) throw new Error('web build failed');

  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = Bun.spawn(['bun', join(ROOT, 'apps/server/src/index.ts')], {
    env: {
      ...process.env,
      ARX_PORT: String(port),
      ARX_DATA_DIR: join(tmp, 'data'),
      ARX_SIGNUP: 'open',
      ARX_WEB_DIR: join(ROOT, 'apps/web/dist'),
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  serverUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    const up = await fetch(`${serverUrl}/api/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) break;
    await Bun.sleep(100);
  }
  browser = await chromium.launch({ executablePath: CHROME });
  const context = await browser.newContext({
    acceptDownloads: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(serverUrl);
  await page.getByRole('tab', { name: 'Регистрация' }).click();
  await page.getByLabel('E-mail').fill(`ssh-${Date.now()}@example.com`);
  await page.locator('input[type=password]').nth(0).fill(MASTER);
  await page.locator('input[type=password]').nth(1).fill(MASTER);
  await page.getByText('Я запомнил(а) мастер-пароль').click();
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
  await page.getByText('Здесь пока пусто').waitFor({ timeout: 15_000 });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
  await server?.exited;
  rmSync(tmp, { recursive: true, force: true });
});

test('a new key from the SSH section works as a file with ssh-keygen', async () => {
  await page.getByRole('button', { name: 'SSH-ключи' }).click();
  await page.getByRole('button', { name: 'Новая', exact: true }).click();
  await page.getByRole('tab', { name: 'SSH-ключ' }).waitFor();
  expect(await page.getByRole('tab', { name: 'SSH-ключ' }).getAttribute('aria-selected')).toBe('true');

  // Nothing to save yet.
  await page.getByPlaceholder('Например, рабочий сервер').fill('Рабочий сервер');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByText('Вставьте приватный ключ или создайте новый').waitFor();

  await page.getByRole('button', { name: 'Создать новый (Ed25519)' }).click();
  await page.getByText('Ключ Ed25519').waitFor();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByText('SSH-ключ', { exact: true }).first().waitFor();

  const publicLine =
    (await page.locator('.kv', { hasText: 'Открытый ключ' }).locator('.kv-value').textContent()) ?? '';
  expect(publicLine).toMatch(/^ssh-ed25519 AAAA\S+ Рабочий сервер$/);
  // The private key stays hidden until asked for.
  const privateRow = page.locator('.kv', { hasText: 'Приватный ключ' });
  expect((await privateRow.locator('.kv-value').textContent()) ?? '').not.toContain('PRIVATE KEY');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Скачать приватный ключ' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('id_ed25519');
  const file = await save(download, 'id_ed25519');
  expect(sshKeygen('-y', '-f', file).trim()).toBe(publicLine);

  const fingerprint =
    (await page.locator('.kv', { hasText: 'Отпечаток' }).locator('.kv-value').textContent()) ?? '';
  expect(sshKeygen('-lf', file).split(' ')[1]).toBe(fingerprint);

  // Copy gives the same bytes as the file, final newline included.
  await page.getByRole('button', { name: 'Копировать: приватный ключ' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(readFileSync(file, 'utf8'));

  await page.getByRole('button', { name: 'Показать' }).click();
  expect((await privateRow.locator('.kv-value').textContent()) ?? '').toContain('OPENSSH PRIVATE KEY');
}, 60_000);

test('an existing key under a passphrase comes in through a file and is found after a reload', async () => {
  const path = join(tmp, 'existing');
  sshKeygen('-t', 'ed25519', '-q', '-f', path, '-N', 'фраза', '-C', 'old@laptop');
  const publicLine = readFileSync(`${path}.pub`, 'utf8').trim();
  const fingerprint = sshKeygen('-lf', `${path}.pub`).split(' ')[1] ?? '';

  await page.getByRole('button', { name: 'Новая', exact: true }).click();
  await page.getByPlaceholder('Например, рабочий сервер').fill('Старый ноутбук');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Из файла' }).click(),
  ]);
  await chooser.setFiles(path);
  await page.getByText('Ключ Ed25519').waitFor();

  // The container hides the comment under the passphrase; the pasted line brings it back.
  await page.getByPlaceholder('ssh-ed25519 AAAA…').fill(publicLine);
  await page.locator('.field', { hasText: 'Парольная фраза' }).locator('input').fill('фраза');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.locator('.kv', { hasText: 'Парольная фраза' }).waitFor();

  await page.reload();
  await page.getByLabel('Мастер-пароль').fill(MASTER);
  await page.getByRole('button', { name: 'Разблокировать' }).click();
  await page.getByRole('button', { name: 'SSH-ключи' }).waitFor();
  await page.getByRole('button', { name: 'SSH-ключи' }).click();

  await page.getByLabel('Поиск').fill('old@laptop');
  await page.locator('.row', { hasText: 'Старый ноутбук' }).click();
  expect(await page.locator('.kv', { hasText: 'Отпечаток' }).locator('.kv-value').textContent()).toBe(
    fingerprint,
  );

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Скачать приватный ключ' }).click(),
  ]);
  const file = await save(download, 'existing-back');
  expect(readFileSync(file, 'utf8')).toBe(readFileSync(path, 'utf8'));
  expect(sshKeygen('-y', '-P', 'фраза', '-f', file).trim().split(' ')[1]).toBe(publicLine.split(' ')[1]);
}, 60_000);

test('a wrong text or a public key from another pair is refused with a clear message', async () => {
  await page.getByRole('button', { name: 'Новая', exact: true }).click();
  await page.getByPlaceholder('Например, рабочий сервер').fill('Ошибка');
  const privateArea = page.getByPlaceholder('-----BEGIN OPENSSH PRIVATE KEY-----');

  await privateArea.fill('это точно не ключ, а просто какой-то длинный текст');
  await page.getByText('Не похоже на приватный SSH-ключ').waitFor();

  await page.getByRole('button', { name: 'Заменить' }).click();
  const path = join(tmp, 'other');
  sshKeygen('-t', 'ed25519', '-q', '-f', path, '-N', '');
  await privateArea.fill(readFileSync(`${path}.pub`, 'utf8'));
  await page.getByText('Это открытый ключ, а здесь нужен приватный').waitFor();

  await page.getByRole('button', { name: 'Заменить' }).click();
  sshKeygen('-t', 'ed25519', '-q', '-f', `${path}2`, '-N', '');
  await privateArea.fill(readFileSync(path, 'utf8'));
  await page.getByPlaceholder('ssh-ed25519 AAAA…').fill(readFileSync(`${path}2.pub`, 'utf8'));
  await page.getByText('Открытый ключ не подходит к этому приватному').waitFor();
  await page.getByRole('button', { name: 'Отмена' }).click();

  expect(errors).toEqual([]);
}, 60_000);
