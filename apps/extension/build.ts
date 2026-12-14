/**
 * Builds the unpacked extension into apps/extension/dist (load it at chrome://extensions → "Load unpacked").
 *
 *   pages (popup, prompt, save bar, inline menu, offscreen)  ES modules, shared chunks in assets/
 *   background.js                                           one ES module (MV3 workers cannot import())
 *   content.js, webauthn-page.js                            classic scripts (content scripts are not modules)
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dir;
const outdir = join(root, 'dist');
const watchMode = process.argv.includes('--dev');

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

const common = {
  target: 'browser',
  minify: !watchMode,
  sourcemap: watchMode ? 'inline' : 'none',
  define: { 'process.env.NODE_ENV': watchMode ? '"development"' : '"production"' },
} as const;

async function build(label: string, config: Parameters<typeof Bun.build>[0]) {
  const result = await Bun.build({ ...common, ...config });
  if (!result.success) {
    console.error(`✗ ${label}`);
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  for (const output of result.outputs) {
    console.log(`${output.path.replace(`${outdir}/`, '')}  ${(output.size / 1024).toFixed(1)} KiB`);
  }
}

const pages = {
  outdir,
  publicPath: '/',
  naming: {
    entry: '[dir]/[name].[ext]',
    chunk: 'assets/[name]-[hash].[ext]',
    asset: 'assets/[name]-[hash].[ext]',
  },
} as const;

// Full-vault pages share one chunk set.
await build('pages', {
  ...pages,
  entrypoints: ['popup.html', 'prompt.html'].map((f) => join(root, f)),
  splitting: true,
});

// Pages framed into websites, built alone so each loads only what it uses.
for (const page of ['notification.html', 'inline-menu.html', 'offscreen.html']) {
  await build(page, { ...pages, entrypoints: [join(root, page)], splitting: false });
}

await build('background', {
  entrypoints: [join(root, 'src/background/index.ts')],
  outdir,
  format: 'esm',
  splitting: false,
  naming: { entry: 'background.js' },
});

for (const [entry, name] of [
  ['src/content/index.ts', 'content.js'],
  ['src/page/webauthn-page.ts', 'webauthn-page.js'],
] as const) {
  await build(name, {
    entrypoints: [join(root, entry)],
    outdir,
    format: 'iife',
    splitting: false,
    naming: { entry: name },
  });
}

const version = (JSON.parse(readFileSync(join(root, '../../package.json'), 'utf8')) as { version: string })
  .version;
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as Record<string, unknown>;
manifest.version = version.replace(/[^0-9.]/g, '') || '0.0.0';
writeFileSync(join(outdir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
cpSync(join(root, 'public'), outdir, { recursive: true });

console.log(`\nArx extension ${manifest.version} → ${outdir}`);
