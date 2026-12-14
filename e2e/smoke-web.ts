/** Manual smoke run of the web vault: registers, creates items, takes screenshots. `bun e2e/smoke-web.ts <outdir>` */
import { chromium } from 'playwright';

const out = process.argv[2] ?? '.';
const BASE = process.env.ARX_URL ?? 'http://127.0.0.1:4090';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? chromium.executablePath(),
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors: string[] = [];
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto(BASE);
await page.screenshot({ path: `${out}/01-login.png` });
await page.getByRole('tab', { name: 'Регистрация' }).click();
const email = `smoke-${Date.now()}@example.com`;
await page.getByLabel('E-mail').fill(email);
await page.locator('input[type=password]').nth(0).fill('correct horse battery staple');
await page.locator('input[type=password]').nth(1).fill('correct horse battery staple');
await page.getByText('Я запомнил(а) мастер-пароль').click();
await page.screenshot({ path: `${out}/02-register.png` });
await page.getByRole('button', { name: 'Создать аккаунт' }).click();
await page
  .getByText('Выберите запись')
  .or(page.getByText('Здесь пока пусто'))
  .first()
  .waitFor({ timeout: 15000 });
await page.screenshot({ path: `${out}/03-empty.png` });

await page.getByRole('button', { name: 'Новая', exact: true }).click();
await page.getByPlaceholder('Например, GitHub').fill('GitHub');
await page.getByPlaceholder('E-mail или имя пользователя').fill('octocat');
await page.getByRole('button', { name: 'Сгенерировать' }).click();
await page
  .getByPlaceholder('otpauth://totp/… или JBSW Y3DP …')
  .fill('otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub');
await page.getByRole('button', { name: 'Добавить сайт' }).click();
await page.getByPlaceholder('https://example.com').fill('github.com');
await page.screenshot({ path: `${out}/04-editor.png`, fullPage: true });
await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
await page.getByText('Код 2FA').first().waitFor();
await page.screenshot({ path: `${out}/05-detail.png` });

await page.getByRole('button', { name: 'Коды 2FA' }).click();
await page.screenshot({ path: `${out}/06-codes.png` });
await page.getByRole('button', { name: 'Импорт', exact: true }).first().click();
await page.screenshot({ path: `${out}/07-import.png` });
await page.getByRole('button', { name: 'Настройки' }).click();
await page.waitForTimeout(500);
await page.screenshot({ path: `${out}/08-settings.png`, fullPage: true });

await page.setViewportSize({ width: 390, height: 800 });
await page.getByRole('button', { name: 'Меню' }).click();
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/09-mobile-menu.png` });

await page.emulateMedia({ colorScheme: 'dark' });
await page.setViewportSize({ width: 1280, height: 800 });
await page.goto(`${BASE}/#/all`);
await page.reload();
await page.getByLabel('Мастер-пароль').fill('correct horse battery staple');
await page.getByRole('button', { name: 'Разблокировать' }).click();
await page.getByText('GitHub').first().click();
await page.screenshot({ path: `${out}/10-dark.png` });

console.log(JSON.stringify({ email, errors }, null, 2));
await browser.close();
