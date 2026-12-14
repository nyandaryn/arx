/**
 * A cluster for real: two server processes talking over HTTP, a real `kill -9`, and in a real Chromium the
 * web vault and the extension carrying on on the other node (CSP, CORS, timers and pokes included).
 *
 *   bun test e2e/cluster.test.ts            (CHROMIUM=/path/to/chromium to use another binary)
 */

import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { type BrowserContext, chromium, type Page } from 'playwright';

const ROOT = join(import.meta.dir, '..');
const CHROME = process.env.CHROMIUM ?? chromium.executablePath();
const DIST = join(ROOT, 'apps/extension/dist');
const MASTER = 'correct horse battery staple';
const EMAIL = `cluster-${Date.now()}@example.com`;
const SECRET = 'an-e2e-cluster-secret-of-sufficient-length';

const portA = 20_000 + Math.floor(Math.random() * 20_000);
const portB = portA + 1;
const A = `http://127.0.0.1:${portA}`;
const B = `http://127.0.0.1:${portB}`;

let tmp: string;
let nodeA: Subprocess;
let nodeB: Subprocess;
let context: BrowserContext;
let extensionId: string;
const cspErrors: string[] = [];

function start(name: string, port: number, url: string, peers: string): Subprocess {
  return Bun.spawn(['bun', join(ROOT, 'apps/server/src/index.ts')], {
    env: {
      ...process.env,
      ARX_PORT: String(port),
      ARX_DATA_DIR: join(tmp, name),
      ARX_SIGNUP: 'open',
      ARX_WEB_DIR: join(ROOT, 'apps/web/dist'),
      ARX_PUBLIC_URL: url,
      ARX_CLUSTER_SECRET: SECRET,
      ARX_CLUSTER_PEERS: peers,
    },
    stdout: 'ignore',
    stderr: 'inherit',
  });
}

async function until<T>(fn: () => Promise<T> | T, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${fn}`);
    await Bun.sleep(100);
  }
}

const info = async (url: string) =>
  fetch(`${url}/api/info`).then(
    (r) => r.json() as Promise<{ nodes: string[]; synced: boolean }>,
    () => null,
  );

function sessionCount(node: string): number {
  const db = new Database(join(tmp, node, 'arx.db'), { readonly: true });
  try {
    return (db.query('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
  } finally {
    db.close();
  }
}

function track(page: Page): Page {
  page.on('console', (m) => {
    if (m.text().includes('Content Security Policy')) cspErrors.push(m.text());
  });
  return page;
}

async function register(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Регистрация' }).click();
  await page.getByLabel('E-mail').fill(EMAIL);
  await page.locator('input[type=password]').nth(0).fill(MASTER);
  await page.locator('input[type=password]').nth(1).fill(MASTER);
  await page.getByText('Я запомнил(а) мастер-пароль').click();
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
}

/** The login form, or the unlock screen if this browser has already been here. */
async function enter(page: Page): Promise<void> {
  const email = page.getByLabel('E-mail');
  const unlock = page.getByRole('button', { name: 'Разблокировать' });
  await email.or(unlock).first().waitFor();
  if (await unlock.isVisible()) {
    await page.getByLabel('Мастер-пароль').fill(MASTER);
    await unlock.click();
    return;
  }
  await email.fill(EMAIL);
  await page.locator('input[type=password]').first().fill(MASTER);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
}

/** Presses the sync button until `name` shows up: replication takes a moment. */
async function syncUntilVisible(page: Page, name: string): Promise<void> {
  await until(async () => {
    if ((await page.getByText(name).count()) > 0) return true;
    await page.getByRole('button', { name: 'Синхронизировать' }).click();
    await Bun.sleep(300);
    return false;
  }, 30_000);
}

async function addItem(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Новая', exact: true }).click();
  await page.getByPlaceholder('Например, GitHub').fill(name);
  await page.getByPlaceholder('E-mail или имя пользователя').fill('octocat');
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByText(name).first().waitFor();
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'arx-cluster-'));
  for (const script of ['apps/web/build.ts', 'apps/extension/build.ts']) {
    const build = Bun.spawnSync(['bun', join(ROOT, script)], { stdout: 'ignore', stderr: 'inherit' });
    if (build.exitCode !== 0) throw new Error(`${script} failed`);
  }
  nodeA = start('a', portA, A, '');
  await until(() => info(A));
  context = await chromium.launchPersistentContext(join(tmp, 'profile'), {
    executablePath: CHROME,
    headless: true,
    args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  extensionId = new URL(worker.url()).host;
}, 180_000);

afterAll(async () => {
  await context?.close();
  nodeA?.kill(9);
  nodeB?.kill(9);
  rmSync(tmp, { recursive: true, force: true });
});

let web: Page;
let popup: Page;

test('a second node joins by one address, with all the data', async () => {
  web = track(await context.newPage());
  await web.goto(A);
  await register(web);
  await web.getByText('Здесь пока пусто').waitFor({ timeout: 30_000 });
  await addItem(web, 'Запись до второго сервера');

  nodeB = start('b', portB, B, A);
  await until(async () => (await info(B))?.nodes?.includes(A) && (await info(A))?.nodes?.includes(B));
  expect((await info(A))?.nodes).toEqual([A, B].sort());

  const onB = track(await context.newPage());
  await onB.goto(B);
  await enter(onB);
  await onB.getByText('Запись до второго сервера').first().waitFor({ timeout: 15_000 });
  await onB.close();

  // A page's CSP is fixed when it loads: this tab must be newer than the node it may move to.
  await web.reload();
  await enter(web);
  await web.getByText('Запись до второго сервера').first().waitFor({ timeout: 15_000 });
}, 90_000);

test('a write on one node reaches the other within moments', async () => {
  await addItem(web, 'Запись для реплики');
  // Far quicker than the 10-second poll: the poke does it.
  const started = Date.now();
  const onB = track(await context.newPage());
  await onB.goto(B);
  await enter(onB);
  await onB.getByText('Запись для реплики').first().waitFor({ timeout: 8_000 });
  expect(Date.now() - started).toBeLessThan(8_000);
  await addItem(onB, 'Запись со второго сервера');
  await onB.close();

  await syncUntilVisible(web, 'Запись со второго сервера');
}, 60_000);

test('the extension signs in through one address and learns the other', async () => {
  popup = track(await context.newPage());
  await popup.setViewportSize({ width: 380, height: 580 });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.getByLabel('Сервер').fill(A);
  await popup.getByLabel('E-mail').fill(EMAIL);
  await popup.locator('input[type=password]').first().fill(MASTER);
  await popup.getByRole('button', { name: 'Войти', exact: true }).click();
  await popup.getByRole('button', { name: 'Заблокировать' }).waitFor({ timeout: 30_000 });
  // Replication takes a moment, and a session the other node never heard of cannot move there.
  await until(() => sessionCount('a') === sessionCount('b'));
}, 60_000);

test('kill -9 on the node in use: web vault and extension carry on, without logging in', async () => {
  nodeA.kill(9);
  await nodeA.exited;

  await web.getByRole('button', { name: 'Синхронизировать' }).click();
  await web.getByText('Работает запасной сервер').waitFor({ timeout: 20_000 });
  await addItem(web, 'Запись после отказа');

  await popup.getByRole('button', { name: 'Все', exact: true }).click();
  await syncUntilVisible(popup, 'Запись после отказа');
  await popup.getByRole('button', { name: 'Настройки', exact: true }).click();
  await popup.getByText(B.replace('http://', ''), { exact: true }).waitFor();
  expect(cspErrors).toEqual([]);
}, 90_000);

test('the failed node comes back, catches up, and clients return to it', async () => {
  nodeA = start('a', portA, A, '');
  await until(async () => (await info(A))?.synced);

  // A reload asks the restarted server for the page; the master password is all it takes.
  await web.goto(A);
  await web.getByLabel('Мастер-пароль').fill(MASTER);
  await web.getByRole('button', { name: 'Разблокировать' }).click();
  await web.getByText('Запись после отказа').first().waitFor({ timeout: 20_000 });
  await until(async () => (await web.getByText('Работает запасной сервер').count()) === 0, 20_000);

  // Written on A, read on B: replication runs both ways again.
  await addItem(web, 'Запись после возвращения');
  const onB = track(await context.newPage());
  await onB.goto(B);
  await enter(onB);
  await onB.getByText('Запись после возвращения').first().waitFor({ timeout: 15_000 });
  await onB.close();
  expect(cspErrors).toEqual([]);
}, 90_000);

test('a session the server ended: the web vault asks to sign in, not for a connection', async () => {
  const admin = (...args: string[]) => {
    const run = Bun.spawnSync(['bun', join(ROOT, 'apps/server/src/cli.ts'), ...args], {
      env: { ...process.env, ARX_DATA_DIR: join(tmp, 'a'), ARX_PUBLIC_URL: A, ARX_CLUSTER_SECRET: SECRET },
      stdout: 'ignore',
      stderr: 'inherit',
    });
    if (run.exitCode !== 0) throw new Error(`admin ${args.join(' ')} failed`);
  };
  const sync = web.getByRole('button', { name: 'Синхронизировать' });

  // B is down, and the session ends on A. B may still know it, so the vault stays open on its cache, but
  // it says what happened and how to go on.
  nodeB.kill(9);
  await nodeB.exited;
  admin('logout', EMAIL);
  await sync.click();
  const again = web.getByRole('button', { name: 'Войти снова' });
  await again.waitFor({ timeout: 20_000 });
  expect(await web.getByText('Нет связи с сервером').count()).toBe(0);
  expect(await web.getByText('Запись после возвращения').count()).toBeGreaterThan(0);
  await again.click();
  await web.getByRole('dialog').getByRole('button', { name: 'Войти снова' }).click();
  await enter(web);
  await web.getByText('Запись после возвращения').first().waitFor({ timeout: 20_000 });

  // B is taken out of the cluster for good; this tab still has it in its list of nodes. When the session
  // ends now, nobody is left to wait for: the login form, saying why.
  admin('cluster-remove', B);
  admin('logout', EMAIL);
  await sync.click();
  await web.getByRole('status').getByText('Сессия завершена').waitFor({ timeout: 20_000 });
  expect(await web.getByText('Нет связи с сервером').count()).toBe(0);
  await enter(web);
  await web.getByText('Запись после возвращения').first().waitFor({ timeout: 20_000 });
  await web.getByText(/^Синхронизировано в/).waitFor({ timeout: 20_000 });
}, 120_000);
