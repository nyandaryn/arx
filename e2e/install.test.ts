/**
 * Installing the extension from the site, as a person does it: open the page without signing in, download
 * the archive through its link, unpack it and load the result into a real Chromium.
 *
 *   bun test e2e/install.test.ts            (CHROMIUM=/path/to/chromium to use another binary)
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { type Browser, chromium } from 'playwright';

const ROOT = join(import.meta.dir, '..');
const CHROME = process.env.CHROMIUM ?? chromium.executablePath();

let tmp: string;
let server: Subprocess;
let serverUrl: string;
let browser: Browser;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'arx-install-'));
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
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
  await server?.exited;
  rmSync(tmp, { recursive: true, force: true });
});

test('the archive served by the site installs into Chromium and its popup opens', async () => {
  const page = await browser.newPage({ acceptDownloads: true });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  // Reachable from the sign-in screen, without an account.
  await page.goto(serverUrl);
  await page.getByRole('link', { name: 'Установить расширение для браузера' }).click();
  await page.getByRole('heading', { name: 'Расширение' }).waitFor();
  await page.getByText(serverUrl, { exact: true }).waitFor();

  const link = page.getByRole('link', { name: 'Скачать расширение' });
  // A new build gets a new URL, so a browser cannot serve the previous archive from its cache.
  const meta = (await fetch(`${serverUrl}/downloads/extension.json`).then((r) => r.json())) as {
    hash: string;
  };
  expect(await link.getAttribute('href')).toBe(`/downloads/arx-extension.zip?v=${meta.hash}`);
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(download.suggestedFilename()).toBe('arx-extension.zip');
  const archive = join(tmp, 'arx-extension.zip');
  await download.saveAs(archive);

  // Back to the sign-in screen.
  await page.getByRole('link', { name: 'Вернуться ко входу' }).click();
  await page.getByRole('tab', { name: 'Вход' }).waitFor();
  expect(errors).toEqual([]);

  const unpacked = join(tmp, 'unpacked');
  const unzip = Bun.spawnSync(['unzip', '-q', archive, '-d', unpacked], { stderr: 'inherit' });
  expect(unzip.exitCode).toBe(0);
  expect(await Bun.file(join(unpacked, 'manifest.json')).exists()).toBe(true);

  const context = await chromium.launchPersistentContext(join(tmp, 'profile'), {
    executablePath: CHROME,
    headless: true,
    args: [`--disable-extensions-except=${unpacked}`, `--load-extension=${unpacked}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).host;
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.getByRole('tab', { name: 'Вход' }).waitFor();
    await popup.getByText('Сервер', { exact: true }).waitFor();
  } finally {
    await context.close();
  }
}, 120_000);
