import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { zipDirectory } from '../zip.ts';

const dir = mkdtempSync(join(tmpdir(), 'arx-zip-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

mkdirSync(join(dir, 'assets/deep'), { recursive: true });
writeFileSync(join(dir, 'manifest.json'), '{"version":"1.2.3"}\n');
writeFileSync(join(dir, 'assets/deep/popup.js'), 'console.log("привет");\n'.repeat(500));
writeFileSync(join(dir, 'empty.txt'), '');

/** Reads the archive the way an unzip tool does: from the central directory at the end. */
function readZip(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const packedSize = view.getUint32(at + 20, true);
    const nameSize = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameSize));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const content = inflateRawSync(bytes.subarray(start, start + packedSize));
    expect(content.length).toBe(view.getUint32(at + 24, true));
    expect(Bun.hash.crc32(content)).toBe(view.getUint32(at + 16, true));
    files.set(name, content.toString());
    at += 46 + nameSize;
  }
  return files;
}

test('packs nested files with paths relative to the directory', () => {
  const files = readZip(zipDirectory(dir));
  expect([...files.keys()]).toEqual(['assets/deep/popup.js', 'empty.txt', 'manifest.json']);
  expect(files.get('manifest.json')).toBe('{"version":"1.2.3"}\n');
  expect(files.get('assets/deep/popup.js')).toBe('console.log("привет");\n'.repeat(500));
  expect(files.get('empty.txt')).toBe('');
});

test('the same files give the same archive', () => {
  expect(Buffer.from(zipDirectory(dir)).equals(Buffer.from(zipDirectory(dir)))).toBe(true);
});
