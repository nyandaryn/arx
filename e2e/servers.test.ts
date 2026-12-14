/**
 * Servers in the web vault, in a real Chromium: create one in its own section, link an SSH key to it, go
 * from the server to the key and back, change the password, and see what a server says when its key is in
 * the trash or deleted.
 *
 *   bun test e2e/servers.test.ts        (CHROMIUM=/path/to/chromium to use another binary)
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { type Browser, chromium, type Page } from 'playwright';

const ROOT = join(import.meta.dir, '..');
const CHROME = process.env.CHROMIUM ?? chromium.executablePath();
const MASTER = 'correct horse battery staple';
const HOST = 'web-1.example.org';

let tmp: string;
let server: Subprocess;
let serverUrl: string;
let browser: Browser;
let page: Page;
let fingerprint = '';
const errors: string[] = [];

/** Screenshots for eyeballing the UI: ARX_SHOTS=/some/dir bun test e2e/servers.test.ts */
async function shot(name: string) {
  const dir = process.env.ARX_SHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`) });
}

const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
const nav = (name: string) => page.locator('.nav-item', { hasText: name });
const kv = (label: string) => page.locator('.detail .kv', { hasText: label });
const heading = () => page.locator('.pane-head h1');
const detailName = () => page.locator('.detail h2');

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'arx-servers-'));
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
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(serverUrl);
  await page.getByRole('tab', { name: 'Регистрация' }).click();
  await page.getByLabel('E-mail').fill(`servers-${Date.now()}@example.com`);
  await page.locator('input[type=password]').nth(0).fill(MASTER);
  await page.locator('input[type=password]').nth(1).fill(MASTER);
  await page.getByText('Я запомнил(а) мастер-пароль').click();
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
  await page.getByText('Здесь пока пусто').waitFor({ timeout: 15_000 });

  // The key the server will be linked to.
  await nav('SSH-ключи').click();
  await page.getByRole('button', { name: 'Новая', exact: true }).click();
  await page.getByPlaceholder('Например, рабочий сервер').fill('Ключ деплоя');
  await page.getByRole('button', { name: 'Создать новый (Ed25519)' }).click();
  await page.getByText('Ключ Ed25519').waitFor();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  fingerprint = (await kv('Отпечаток').locator('.kv-value').textContent()) ?? '';
  expect(fingerprint).toMatch(/^SHA256:/);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
  await server?.exited;
  rmSync(tmp, { recursive: true, force: true });
});

test('a server from its own section, linked to an SSH key', async () => {
  await nav('Серверы').click();
  expect(await heading().textContent()).toBe('Серверы');
  await page.getByText('Серверов пока нет').waitFor();
  await shot('servers-01-empty');
  await page.getByRole('button', { name: 'Новый сервер' }).click();
  expect(await page.getByRole('tab', { name: 'Сервер', exact: true }).getAttribute('aria-selected')).toBe(
    'true',
  );

  // A server needs an address, and a port has to be one.
  await page.getByPlaceholder('Например, prod-web-1').fill('Прод веб');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByText('Укажите адрес сервера').waitFor();
  await page.getByLabel('Адрес', { exact: true }).fill(`  ${HOST} `);
  await page.getByLabel('Порт', { exact: true }).fill('99999');
  await page.getByText('Порт — число от 1 до 65535').waitFor();
  await page.getByLabel('Порт', { exact: true }).fill('2222');
  await page.getByLabel('Пользователь', { exact: true }).fill('ops');

  // The password has the controls a login's password has.
  const password = page.getByLabel('Пароль', { exact: true });
  await page.getByRole('button', { name: 'Сгенерировать' }).click();
  expect((await password.inputValue()).length).toBeGreaterThan(11);
  expect(await password.getAttribute('type')).toBe('password');
  await page.getByText('Надёжность:').waitFor();
  await password.fill('sudo-pass-1');

  // The picker lists the vault's keys by name and fingerprint, after "none".
  const picker = page.getByLabel('SSH-ключ', { exact: true });
  expect(await picker.locator('option').allTextContents()).toEqual([
    'Без ключа',
    `Ключ деплоя · ${fingerprint}`,
  ]);
  await picker.selectOption({ label: `Ключ деплоя · ${fingerprint}` });
  await page.getByLabel('Заметки').fill('стойка 4');
  await shot('servers-02-editor');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();

  await detailName().waitFor();
  expect(await detailName().textContent()).toBe('Прод веб');
  expect(await page.locator('.detail-head .faint').textContent()).toBe('Сервер');
  expect(await kv('Адрес').locator('.kv-value').textContent()).toBe(HOST);
  expect(await kv('Адрес').locator('.kv-label').textContent()).toBe('Адрес · порт 2222');
  expect(await kv('Пользователь').locator('.kv-value').textContent()).toBe('ops');
  expect(await kv('Команда').locator('.kv-value').textContent()).toBe(`ssh -p 2222 ops@${HOST}`);

  // The password stays hidden until asked for; copying does not need it shown.
  const secret = kv('Пароль').first();
  expect((await secret.locator('.kv-value').textContent()) ?? '').not.toContain('sudo-pass-1');
  await page.getByRole('button', { name: 'Копировать: пароль' }).click();
  expect(await clipboard()).toBe('sudo-pass-1');
  await secret.getByRole('button', { name: 'Показать' }).click();
  expect(await secret.locator('.kv-value').textContent()).toBe('sudo-pass-1');

  await page.getByRole('button', { name: 'Копировать: адрес' }).click();
  expect(await clipboard()).toBe(HOST);
  await page.getByRole('button', { name: 'Копировать: пользователь' }).click();
  expect(await clipboard()).toBe('ops');
  await page.getByRole('button', { name: 'Копировать: команда' }).click();
  expect(await clipboard()).toBe(`ssh -p 2222 ops@${HOST}`);

  // The linked key, by name and fingerprint.
  const key = page.getByTitle('Открыть ключ');
  expect(await key.locator('.kv-value').textContent()).toBe('Ключ деплоя');
  expect(await key.locator('.kv-label').textContent()).toBe(fingerprint);
  await shot('servers-03-detail');

  // In the list: the address with its port and the user; counted in the sidebar; not a login.
  const row = page.locator('.list .row', { hasText: 'Прод веб' });
  expect(await row.locator('.row-sub').textContent()).toBe(`ops@${HOST}:2222`);
  expect(await nav('Серверы').locator('.nav-count').textContent()).toBe('1');
  await nav('Логины').click();
  await page.getByText('Здесь пока пусто').waitFor();
  await nav('Все записи').click();
  await page.locator('.list .row', { hasText: 'Прод веб' }).waitFor();
}, 60_000);

test('from the server to its key and from the key back to the server', async () => {
  await nav('Серверы').click();
  await page.locator('.list .row', { hasText: 'Прод веб' }).click();
  await page.getByTitle('Открыть ключ').click();
  await page.getByText('Серверы с этим ключом').waitFor();
  expect(await heading().textContent()).toBe('SSH-ключи');
  expect(await detailName().textContent()).toBe('Ключ деплоя');
  expect(await kv('Отпечаток').locator('.kv-value').textContent()).toBe(fingerprint);

  const used = page.getByTitle('Открыть сервер');
  expect(await used.count()).toBe(1);
  expect(await used.locator('.kv-value').textContent()).toBe('Прод веб');
  expect(await used.locator('.kv-label').textContent()).toBe(`ops@${HOST}:2222`);
  await shot('servers-04-key-with-servers');
  await used.click();
  await kv('Команда').waitFor();
  expect(await heading().textContent()).toBe('Серверы');
  expect(await detailName().textContent()).toBe('Прод веб');
}, 60_000);

test('a changed password goes to the history; the server is found by host and user after a reload', async () => {
  await page.getByRole('button', { name: 'Изменить' }).click();
  expect(await page.getByLabel('Порт', { exact: true }).inputValue()).toBe('2222');
  expect(await page.getByLabel('SSH-ключ', { exact: true }).locator('option:checked').textContent()).toBe(
    `Ключ деплоя · ${fingerprint}`,
  );
  await page.getByLabel('Пароль', { exact: true }).fill('sudo-pass-2');
  // The default port is not shown anywhere.
  await page.getByLabel('Порт', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByText('История паролей (1)').click();
  await page.locator('.detail .kv', { hasText: 'заменён' }).getByText('sudo-pass-1').waitFor();
  expect(await kv('Адрес').locator('.kv-label').textContent()).toBe('Адрес');
  expect(await kv('Команда').locator('.kv-value').textContent()).toBe(`ssh ops@${HOST}`);

  await page.reload();
  await page.getByLabel('Мастер-пароль').fill(MASTER);
  await page.getByRole('button', { name: 'Разблокировать' }).click();
  await nav('Серверы').waitFor();
  expect(await heading().textContent()).toBe('Серверы');
  const row = page.locator('.list .row', { hasText: 'Прод веб' });
  for (const [query, found] of [
    ['web-1.example', 1],
    ['OPS', 1],
    ['sudo-pass-2', 0],
  ] as const) {
    await page.getByLabel('Поиск').fill(query);
    if (found) await row.waitFor();
    else await page.getByText('Ничего не найдено').waitFor();
    expect(await row.count()).toBe(found);
  }
  await page.getByLabel('Поиск').fill('');
  expect(await row.locator('.row-sub').textContent()).toBe(`ops@${HOST}`);
}, 60_000);

test('a key in the trash, and then a deleted one, is said plainly', async () => {
  await nav('SSH-ключи').click();
  await page.locator('.list .row', { hasText: 'Ключ деплоя' }).click();
  await page.getByRole('button', { name: 'В корзину' }).click();
  await page.getByText('Перемещено в корзину').waitFor();

  await nav('Серверы').click();
  await page.locator('.list .row', { hasText: 'Прод веб' }).click();
  const key = page.getByTitle('Открыть ключ');
  expect(await key.locator('.kv-value').textContent()).toBe('Ключ деплоя');
  expect(await key.locator('.kv-label').textContent()).toBe(`Ключ в корзине · ${fingerprint}`);
  await shot('servers-05-key-in-trash');

  // It still opens: in the trash, where it can be restored or deleted for good.
  await key.click();
  await page.getByText('Запись в корзине.').waitFor();
  expect(await heading().textContent()).toBe('Корзина');
  expect(await detailName().textContent()).toBe('Ключ деплоя');
  await page.getByRole('button', { name: 'Удалить навсегда' }).click();
  await page.getByRole('button', { name: 'Удалить', exact: true }).click();
  await page.getByText('Корзина пуста').waitFor();

  await nav('Серверы').click();
  await page.locator('.list .row', { hasText: 'Прод веб' }).click();
  await page.getByText('Ключ не найден').waitFor();
  await page.getByText('Привязанный SSH-ключ удалён из хранилища').waitFor();
  expect(await page.getByTitle('Открыть ключ').count()).toBe(0);
  // The rest of the server is as it was.
  expect(await kv('Команда').locator('.kv-value').textContent()).toBe(`ssh ops@${HOST}`);
  await shot('servers-06-key-missing');

  // The editor shows the broken link and lets it go.
  await page.getByRole('button', { name: 'Изменить' }).click();
  const picker = page.getByLabel('SSH-ключ', { exact: true });
  expect(await picker.locator('option').allTextContents()).toEqual(['Без ключа', 'Ключ не найден']);
  expect(await picker.locator('option:checked').textContent()).toBe('Ключ не найден');
  await page.getByText('Привязанный ключ удалён из хранилища').waitFor();
  await picker.selectOption({ label: 'Без ключа' });
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await kv('Команда').waitFor();
  expect(await page.getByText('Ключ не найден').count()).toBe(0);
  expect(await page.locator('.detail .section-title', { hasText: 'SSH-ключ' }).count()).toBe(0);

  expect(errors).toEqual([]);
}, 60_000);
