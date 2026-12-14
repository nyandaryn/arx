/**
 * Production build of the web vault into apps/web/dist (served by the Arx server), with the extension packed
 * into dist/downloads for the "Расширение" page.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipDirectory } from './zip.ts';

const root = import.meta.dir;
const outdir = join(root, 'dist');

rmSync(outdir, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [join(root, 'index.html')],
  outdir,
  target: 'browser',
  minify: true,
  publicPath: '/',
  sourcemap: 'none',
  naming: {
    entry: '[dir]/[name].[ext]',
    chunk: 'assets/[name]-[hash].[ext]',
    asset: 'assets/[name]-[hash].[ext]',
  },
  define: { 'process.env.NODE_ENV': '"production"' },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

for (const output of result.outputs) {
  console.log(`${output.path.replace(`${root}/`, '')}  ${(output.size / 1024).toFixed(1)} KiB`);
}

const extensionRoot = join(root, '../extension');
const extensionBuild = Bun.spawnSync([process.execPath, join(extensionRoot, 'build.ts')], {
  stdout: 'ignore',
  stderr: 'inherit',
});
if (extensionBuild.exitCode !== 0) {
  console.error('extension build failed');
  process.exit(1);
}

const extensionDist = join(extensionRoot, 'dist');
const { version } = JSON.parse(readFileSync(join(extensionDist, 'manifest.json'), 'utf8')) as {
  version: string;
};
const archive = zipDirectory(extensionDist);
const downloads = join(outdir, 'downloads');
mkdirSync(downloads, { recursive: true });
writeFileSync(join(downloads, 'arx-extension.zip'), archive);
const hash = new Bun.CryptoHasher('sha256').update(archive).digest('hex').slice(0, 16);
writeFileSync(
  join(downloads, 'extension.json'),
  `${JSON.stringify({ version, size: archive.length, hash })}\n`,
);
console.log(
  `dist/downloads/arx-extension.zip  ${(archive.length / 1024).toFixed(1)} KiB (version ${version})`,
);
