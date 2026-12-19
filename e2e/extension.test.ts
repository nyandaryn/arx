/**
 * The Chrome extension end to end: a real Chromium with the built extension, a real Arx server and the
 * demo website (e2e/rp-site.ts). Covers registration in the popup, the save bar, filling from the inline
 * menu and passkey registration / sign-in verified by @simplewebauthn/server.
 *
 *   bun test e2e            (CHROMIUM=/path/to/chromium to use another binary)
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTotp, totpCode } from '@arx/core';
import type { Subprocess } from 'bun';
import { type BrowserContext, chromium, type Frame, type Page } from 'playwright';
import { startRpSite } from './rp-site.ts';

const ROOT = join(import.meta.dir, '..');
const DIST = join(ROOT, 'apps/extension/dist');
const CHROME = process.env.CHROMIUM ?? chromium.executablePath();
const MASTER = 'correct horse battery staple';

let tmp: string;
let server: Subprocess;
let serverUrl: string;
let site: ReturnType<typeof startRpSite>;
let context: BrowserContext;
let extensionId: string;
const pageErrors: string[] = [];

async function until<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeout = 15_000,
): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(100);
  }
}

const frameOf = (page: Page, path: string) =>
  until<Frame>(() => page.frames().find((f) => f.url().includes(`/${path}`)) ?? null);

/** Screenshots for eyeballing the UI: ARX_SHOTS=/some/dir bun test e2e */
async function shot(page: Page | Frame, name: string) {
  const dir = process.env.ARX_SHOTS;
  if (!dir) return;
  const target = 'page' in page ? page.page() : page;
  await target.screenshot({ path: join(dir, `${name}.png`) });
}

/** The save bar's frame is sized to its content: nothing is cut off at the bottom or the right. */
const barFits = (bar: Frame) =>
  until(() =>
    bar.evaluate(() => {
      const el = document.querySelector('.bar');
      const actions = document.querySelector('.bar-actions');
      if (!el || !actions) return false;
      const fitsHeight = Math.abs(el.getBoundingClientRect().height - window.innerHeight) < 1;
      return fitsHeight && actions.scrollWidth <= actions.clientWidth;
    }),
  );

function track(page: Page): Page {
  page.on('pageerror', (e) => pageErrors.push(`${page.url()}: ${e}`));
  return page;
}

/** The popup page in a tab, at the size Chrome gives the real popup. */
async function popup(): Promise<Page> {
  const page = track(await context.newPage());
  await page.setViewportSize({ width: 380, height: 580 });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return page;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'arx-e2e-'));
  const build = Bun.spawnSync(['bun', join(ROOT, 'apps/extension/build.ts')], {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  if (build.exitCode !== 0) throw new Error('extension build failed');

  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = Bun.spawn(['bun', join(ROOT, 'apps/server/src/index.ts')], {
    env: {
      ...process.env,
      ARX_PORT: String(port),
      ARX_DATA_DIR: join(tmp, 'data'),
      ARX_SIGNUP: 'open',
      ARX_WEB_DIR: '',
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  serverUrl = `http://127.0.0.1:${port}`;
  await until(() =>
    fetch(`${serverUrl}/api/health`).then(
      (r) => r.ok,
      () => false,
    ),
  );

  site = startRpSite(0);

  context = await chromium.launchPersistentContext(join(tmp, 'profile'), {
    executablePath: CHROME,
    headless: true,
    args: [
      `--disable-extensions-except=${DIST}`,
      `--load-extension=${DIST}`,
      // Sibling subdomains of one registrable domain, all served by the demo site.
      '--host-resolver-rules=MAP *.arx.test localhost',
    ],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  extensionId = new URL(worker.url()).host;
}, 120_000);

afterAll(async () => {
  await context?.close();
  site?.stop(true);
  server?.kill();
  rmSync(tmp, { recursive: true, force: true });
});

test('registers an account from the popup', async () => {
  const page = await popup();
  await page.getByLabel('Сервер').fill(serverUrl);
  await page.getByRole('tab', { name: 'Регистрация' }).click();
  await page.getByLabel('E-mail').fill(`e2e-${Date.now()}@example.com`);
  await page.locator('input[type=password]').nth(0).fill(MASTER);
  await page.locator('input[type=password]').nth(1).fill(MASTER);
  await page.getByText('Я запомнил(а) мастер-пароль').click();
  await shot(page, 'ext-01-register');
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
  await page.getByRole('button', { name: 'Заблокировать' }).waitFor({ timeout: 30_000 });
  await shot(page, 'ext-02-site-empty');
  await page.close();
}, 60_000);

test('offers to save a submitted login and fills it from the inline menu', async () => {
  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/login`);
  await page.locator('#username').fill('bob');
  await page.locator('#password').fill('hunter2-very-secret');
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.locator('#welcome').waitFor();

  // The save bar survives the navigation the form caused.
  const bar = await frameOf(page, 'notification.html');
  await bar.getByText('Сохранить пароль в Arx?').waitFor();
  await barFits(bar);
  await shot(page, 'ext-03-save-bar');
  await bar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await until(() => !page.frames().some((f) => f.url().includes('notification.html')));

  // Back on the login page: the Arx button in the field opens the menu with the saved login.
  await page.goto(`http://localhost:${site.port}/login`);
  const username = page.locator('#username');
  await username.click();
  const box = await until(async () => {
    const b = await username.boundingBox();
    return b && b.width > 0 ? b : null;
  });
  await Bun.sleep(300);
  await page.mouse.click(box.x + box.width - 6 - 11, box.y + box.height / 2);
  const menu = await frameOf(page, 'inline-menu.html');
  await menu.getByText('bob').waitFor();
  await shot(page, 'ext-04-inline-menu');
  await menu.getByText('bob').click();
  await until(async () => (await page.locator('#password').inputValue()) === 'hunter2-very-secret');
  expect(await username.inputValue()).toBe('bob');
}, 60_000);

test('fills the current 2FA code and counts matches on the badge', async () => {
  // Add a 2FA secret to the saved login through the popup editor.
  const vault = await popup();
  await vault.getByRole('button', { name: 'Все' }).click();
  await vault.getByText('bob').click();
  await vault.getByRole('button', { name: 'Изменить' }).click();
  await vault.getByPlaceholder('otpauth://totp/… или JBSW Y3DP …').fill('JBSWY3DPEHPK3PXP');
  await vault.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await vault.getByText('Код 2FA').first().waitFor();
  await vault.close();

  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/otp`);
  await page.bringToFront();
  const code = page.locator('#code');
  await code.click();
  const box = await until(async () => {
    const b = await code.boundingBox();
    return b && b.width > 0 ? b : null;
  });
  await Bun.sleep(300);
  await page.mouse.click(box.x + box.width - 6 - 11, box.y + box.height / 2);
  const menu = await frameOf(page, 'inline-menu.html');
  await menu.getByText('bob').click();
  const secret = parseTotp('JBSWY3DPEHPK3PXP');
  const filled = await until(async () => (await code.inputValue()) || null);
  const now = Date.now();
  expect([await totpCode(secret, now), await totpCode(secret, now - 30_000)]).toContain(filled);

  const worker = context.serviceWorkers()[0];
  if (!worker) throw new Error('no service worker');
  const badge = await until(() =>
    worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return tab?.id === undefined ? null : chrome.action.getBadgeText({ tabId: tab.id });
    }, page.url()),
  );
  expect(badge).toBe('1');
}, 60_000);

test('creates a passkey and signs in with it', async () => {
  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/passkeys`);
  await expect(until(async () => (await page.locator('#uvpaa').textContent()) === 'да')).resolves.toBe(true);

  const createPrompt = context.waitForEvent('page', (p) => p.url().includes('/prompt.html'));
  await page.getByRole('button', { name: 'Создать passkey' }).click();
  const prompt = track(await createPrompt);
  await prompt.setViewportSize({ width: 420, height: 560 });
  await prompt.getByRole('button', { name: 'Сохранить passkey' }).waitFor();
  await shot(prompt, 'ext-05-passkey-create');
  // The site's login (bob) is offered but not chosen: the passkey is for another user, so a new item is.
  // Search finds any login; Enter in the search box saves nothing.
  const fresh = prompt.getByRole('radio', { name: /Новая запись/ });
  await expect(fresh.getAttribute('aria-checked')).resolves.toBe('true');
  await prompt.getByRole('radio', { name: /bob · localhost/ }).waitFor();
  const search = prompt.getByRole('searchbox', { name: 'Поиск записи' });
  await search.fill('нет такой записи');
  await search.press('Enter');
  await prompt.getByText('Ничего не найдено').waitFor();
  await search.fill('bob');
  await expect(prompt.getByRole('radio', { name: /bob · localhost/ }).count()).resolves.toBe(1);
  await search.fill('');
  await expect(fresh.getAttribute('aria-checked')).resolves.toBe('true');
  await prompt.getByRole('button', { name: 'Сохранить passkey' }).click();
  await page.getByText('Passkey зарегистрирован: alice@example.com').waitFor({ timeout: 20_000 });

  const getPrompt = context.waitForEvent('page', (p) => p.url().includes('/prompt.html'));
  await page.getByRole('button', { name: 'Войти с passkey' }).click();
  const prompt2 = track(await getPrompt);
  await prompt2.setViewportSize({ width: 420, height: 560 });
  await prompt2.getByRole('button', { name: 'Войти', exact: true }).waitFor();
  await shot(prompt2, 'ext-06-passkey-get');
  // The site requires user verification, but the vault is unlocked: no master password is asked.
  await expect(prompt2.getByLabel('Мастер-пароль').count()).resolves.toBe(0);
  await prompt2.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByText('Вошли как alice@example.com').waitFor({ timeout: 20_000 });

  // The passkey is in the vault, on a login for the site.
  const vault = await popup();
  await vault.getByRole('button', { name: 'Все' }).click();
  await vault.getByText('alice@example.com').first().waitFor();
  await shot(vault, 'ext-07-all');
  await vault.getByText('alice@example.com').first().click();
  await vault.getByText('Passkeys').first().waitFor();
  await shot(vault, 'ext-08-detail');
  await vault.emulateMedia({ colorScheme: 'dark' });
  await vault.getByRole('button', { name: 'Назад' }).click();
  await vault.getByRole('button', { name: 'Настройки' }).click();
  await vault.getByText('Блокировка').waitFor();
  await shot(vault, 'ext-09-settings-dark');
}, 90_000);

test('a copy of the inline menu framed by a website gets nothing', async () => {
  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/login`);
  await page.evaluate((id) => {
    const frame = document.createElement('iframe');
    frame.src = `chrome-extension://${id}/inline-menu.html#00000000-0000-4000-8000-000000000000`;
    document.body.append(frame);
  }, extensionId);
  const menu = await frameOf(page, 'inline-menu.html');
  await menu.waitForLoadState();
  await Bun.sleep(500);
  const result = await menu.evaluate(
    (nonce) => chrome.runtime.sendMessage({ type: 'rpc', method: 'inlineState', args: [nonce] }),
    '00000000-0000-4000-8000-000000000000',
  );
  expect(result).toEqual({ ok: false, error: { name: 'Error', message: 'unknown inline menu' } });
  // A framed page cannot use the trusted API either.
  const secrets = await menu.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'rpc', method: 'save', args: [] }),
  );
  expect(secrets).toEqual({ ok: false, error: { name: 'Error', message: 'no such method: save' } });
  expect(await menu.locator('.inline-row').count()).toBe(0);
}, 60_000);

test('a site that cancels the prompt gets NotAllowedError', async () => {
  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/passkeys`);
  const getPrompt = context.waitForEvent('page', (p) => p.url().includes('/prompt.html'));
  await page.getByRole('button', { name: 'Войти с passkey' }).click();
  const prompt = await getPrompt;
  await prompt.getByRole('button', { name: 'Отмена' }).click();
  await page.getByText('Ошибка: NotAllowedError').waitFor({ timeout: 20_000 });
}, 60_000);

test('only the service worker can write the clipboard', async () => {
  const worker = context.serviceWorkers()[0];
  if (!worker) throw new Error('no service worker');
  const copy = { target: 'offscreen', type: 'copy', text: 'arx-clipboard-check' };
  const fromWorker = await worker.evaluate(async (message) => {
    const url = chrome.runtime.getURL('offscreen.html');
    const open = await chrome.runtime.getContexts({ documentUrls: [url] });
    if (open.length === 0) {
      await chrome.offscreen.createDocument({
        url,
        reasons: [chrome.offscreen.Reason.CLIPBOARD],
        justification: 'test',
      });
    }
    return chrome.runtime.sendMessage(message);
  }, copy);
  expect(fromWorker).toBe(true);

  const page = await popup();
  const fromPage = await page.evaluate(
    (message) =>
      chrome.runtime.sendMessage(message).then(
        (r) => r ?? 'no answer',
        () => 'no answer',
      ),
    copy,
  );
  expect(fromPage).toBe('no answer');
  await page.close();
}, 30_000);

test('a server item in the popup: listed with its address, its password copied, never offered to a page', async () => {
  const vault = await popup();
  const pageUrl = `http://localhost:${site.port}/login`;
  // Saved through the worker, as the popup's editor does. Its host is the demo site's own.
  const made = await vault.evaluate(async () => {
    const rpc = (method: string, ...args: unknown[]) =>
      chrome.runtime.sendMessage({ type: 'rpc', method, args });
    const now = new Date().toISOString();
    const common = { createdAt: now, updatedAt: now };
    const key = await rpc('save', {
      type: 'ssh',
      name: 'Ключ демо',
      ...common,
      ssh: { privateKey: 'k', fingerprint: 'SHA256:demo' },
    });
    const server = await rpc('save', {
      type: 'server',
      name: 'Демо-сервер',
      ...common,
      server: {
        host: 'localhost',
        port: 2222,
        username: 'ops',
        password: 'server-sudo-pass',
        sshKeyId: key.value.id,
      },
    });
    return { ok: key.ok && server.ok, serverId: server.value.id as string };
  });
  expect(made.ok).toBe(true);

  await vault.getByRole('button', { name: 'Все' }).click();
  const row = vault.locator('.row', { hasText: 'Демо-сервер' });
  expect(await row.locator('.row-sub').textContent()).toBe('ops@localhost:2222');
  expect(await row.locator('.avatar svg').count()).toBe(1);
  await shot(vault, 'ext-12-server-in-list');

  // Found by host and by user name.
  await vault.getByLabel('Поиск').fill('ops');
  expect(await vault.locator('.row').count()).toBe(1);
  await vault.getByLabel('Поиск').fill('localhost:');
  await vault.getByText('Ничего не найдено').waitFor();
  await vault.getByLabel('Поиск').fill('localh');
  await row.waitFor();

  // Copying goes through the worker, like a login's password.
  await row.getByRole('button', { name: 'Копировать: пароль' }).click();
  await vault.getByText('Пароль: скопировано').waitFor();
  const reader = track(await context.newPage());
  await context.grantPermissions(['clipboard-read'], { origin: `http://localhost:${site.port}` });
  await reader.goto(pageUrl);
  await reader.bringToFront();
  expect(await until(() => reader.evaluate(() => navigator.clipboard.readText()))).toBe('server-sudo-pass');

  // The page it "matches" by host gets logins only: a server is not offered and cannot be filled in.
  await vault.bringToFront();
  const offered = await vault.evaluate(
    async ({ url, serverId }) => {
      const rpc = (method: string, ...args: unknown[]) =>
        chrome.runtime.sendMessage({ type: 'rpc', method, args });
      const [tab] = await chrome.tabs.query({ url });
      const matches = await rpc('tabMatches', url);
      const fill = await rpc('fill', tab?.id, serverId);
      return {
        matches: matches.value as string[],
        filled: fill.ok as boolean,
        error: fill.error?.message as string,
      };
    },
    { url: pageUrl, serverId: made.serverId },
  );
  expect(offered.matches.length).toBeGreaterThan(0);
  expect(offered.matches).not.toContain(made.serverId);
  expect(offered).toMatchObject({ filled: false, error: 'no such login' });
  expect(await reader.locator('#password').inputValue()).toBe('');
  await reader.close();

  // The card: the command, the linked key, and no "fill" button.
  await row.click();
  expect(await vault.locator('.kv', { hasText: 'Команда' }).locator('.kv-value').textContent()).toBe(
    'ssh -p 2222 ops@localhost',
  );
  expect(await vault.getByRole('button', { name: /^Заполнить/ }).count()).toBe(0);
  await shot(vault, 'ext-13-server-detail');
  await vault.getByTitle('Открыть ключ').click();
  await vault.getByTitle('Открыть сервер').click();
  await vault.locator('.kv', { hasText: 'Команда' }).waitFor();
  await vault.close();
}, 60_000);

test('a sibling subdomain is another site: its password is saved, not updated', async () => {
  const signIn = async (host: string, password: string) => {
    const page = track(await context.newPage());
    await page.goto(`http://${host}:${site.port}/login`);
    await page.locator('#username').fill('dave');
    await page.locator('#password').fill(password);
    await page.locator('#password').press('Enter');
    await page.locator('#welcome').waitFor();
    return { page, bar: await frameOf(page, 'notification.html') };
  };
  const gone = (page: Page) => until(() => !page.frames().some((f) => f.url().includes('notification.html')));

  const tasks = await signIn('tasks.arx.test', 'tasks-secret-1');
  await tasks.bar.getByText('Сохранить пароль в Arx?').waitFor();
  await tasks.bar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await gone(tasks.page);

  // Same username on billing.arx.test: a new login for that site, tasks' password stays as it is.
  const billing = await signIn('billing.arx.test', 'billing-secret-1');
  await billing.bar.getByText('Сохранить пароль в Arx?').waitFor();
  await billing.bar.getByText('billing.arx.test · dave').waitFor();
  await shot(billing.page, 'ext-11-save-bar-sibling');
  await billing.bar.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await gone(billing.page);

  // A new password on tasks updates tasks' own login; "never" there silences tasks only.
  const again = await signIn('tasks.arx.test', 'tasks-secret-2');
  await again.bar.getByText('Обновить пароль в «tasks.arx.test»?').waitFor();
  await again.bar.getByRole('button', { name: 'Никогда для сайта' }).click();
  await gone(again.page);

  const changed = await signIn('billing.arx.test', 'billing-secret-2');
  await changed.bar.getByText('Обновить пароль в «billing.arx.test»?').waitFor();
  await changed.bar.getByRole('button', { name: 'Не сейчас' }).click();
  await gone(changed.page);
}, 60_000);

test('the save bar fits its content while Arx is locked', async () => {
  const vault = await popup();
  await vault.getByRole('button', { name: 'Заблокировать' }).click();
  await vault.getByRole('button', { name: 'Разблокировать' }).waitFor();
  await vault.close();

  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/login`);
  await page.locator('#username').fill('carol');
  await page.locator('#password').fill('another-secret-pass');
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.locator('#welcome').waitFor();

  const bar = await frameOf(page, 'notification.html');
  await bar.getByText('Arx заблокирован').waitFor();
  await barFits(bar);
  await shot(page, 'ext-10-save-bar-locked');
  await bar.getByRole('button', { name: 'Никогда для сайта' }).waitFor();
  await bar.getByRole('button', { name: 'Не сейчас' }).click();
  await until(() => !page.frames().some((f) => f.url().includes('notification.html')));
}, 60_000);

/** The popup over a site's tab, as the save bar's «Разблокировать» opens it (as a page: headless has no toolbar). */
async function popupFor(site: Page): Promise<Page> {
  const url = site.url();
  const worker = context.serviceWorkers()[0];
  if (!worker) throw new Error('no service worker');
  const tabId = await until(() =>
    // Earlier tests left tabs on the same URL: the newest one is this page.
    worker.evaluate(
      async (u) => Math.max(0, ...(await chrome.tabs.query({ url: u })).map((t) => t.id ?? 0)) || null,
      url,
    ),
  );
  const page = track(await context.newPage());
  await page.setViewportSize({ width: 380, height: 580 });
  await page.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  return page;
}

async function lockVault() {
  const vault = await popup();
  const lock = vault.getByRole('button', { name: 'Заблокировать' });
  const unlock = vault.getByRole('button', { name: 'Разблокировать' });
  await lock.or(unlock).waitFor();
  if (await lock.isVisible()) await lock.click();
  await unlock.waitFor();
  await vault.close();
}

async function savedLogin(username: string): Promise<string | null> {
  const vault = await popup();
  const password = await vault.evaluate(async (name) => {
    const rpc = (method: string, ...args: unknown[]) =>
      chrome.runtime.sendMessage({ type: 'rpc', method, args });
    await rpc('ping');
    for (let i = 0; i < 50; i++) {
      const port = chrome.runtime.connect({ name: 'vault' });
      const snapshot = await new Promise<{
        entries: { item: { type: string; login?: { username: string; password: string } } }[];
      }>((resolve) => port.onMessage.addListener((m) => m.type === 'snapshot' && resolve(m.snapshot)));
      port.disconnect();
      const hit = snapshot.entries.find((e) => e.item.type === 'login' && e.item.login?.username === name);
      if (hit) return hit.item.login?.password ?? null;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }, username);
  await vault.close();
  return password;
}

test('a login submitted while Arx is locked is offered in the popup right after unlocking', async () => {
  await lockVault();
  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/login`);
  await page.locator('#username').fill('locked-dave');
  await page.locator('#password').fill('dave-secret-pass');
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.locator('#welcome').waitFor();
  const bar = await frameOf(page, 'notification.html');
  await bar.getByText('Arx заблокирован').waitFor();

  const pop = await popupFor(page);
  await pop.locator('input[type=password]').fill(MASTER);
  await pop.getByRole('button', { name: 'Разблокировать' }).click();
  const card = pop.locator('.popup-save');
  await card.getByText('Сохранить пароль в Arx?').waitFor();
  expect(await card.locator('.row-sub').textContent()).toBe('localhost · locked-dave');
  await shot(pop, 'ext-14-popup-save-after-unlock');
  await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await pop.getByText('Пароль сохранён').waitFor();
  await until(() => !page.frames().some((f) => f.url().includes('notification.html')));
  await pop.close();
  expect(await savedLogin('locked-dave')).toBe('dave-secret-pass');
  await page.close();
}, 60_000);

test('a login typed while Arx is locked is offered in the popup right after unlocking', async () => {
  await lockVault();
  const page = track(await context.newPage());
  await page.goto(`http://localhost:${site.port}/login`);
  await page.locator('#username').fill('erin');
  await page.locator('#password').fill('erin-typed-secret');

  const pop = await popupFor(page);
  await pop.locator('input[type=password]').fill(MASTER);
  await pop.getByRole('button', { name: 'Разблокировать' }).click();
  const card = pop.locator('.popup-save');
  await card.getByText('Сохранить пароль в Arx?').waitFor();
  expect(await card.locator('.row-sub').textContent()).toBe('localhost · erin');
  await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await pop.getByText('Пароль сохранён').waitFor();
  await pop.close();
  expect(await savedLogin('erin')).toBe('erin-typed-secret');

  // Opening the popup again offers nothing: the login is saved, and only an unlock looks at typed fields.
  const again = await popupFor(page);
  await again.getByRole('button', { name: 'Заблокировать' }).waitFor();
  await Bun.sleep(500);
  expect(await again.locator('.popup-save').count()).toBe(0);
  await again.close();
  await page.close();
}, 60_000);

test('no page errors', () => {
  expect(pageErrors).toEqual([]);
});
