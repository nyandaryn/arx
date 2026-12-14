/**
 * A minimal ZIP writer for packing the built extension. The output depends only on the files: entries are
 * sorted and timestamps fixed, so the same build gives the same archive.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const DEFLATE = 8;
/** 1980-01-01, the earliest date a ZIP entry can hold. */
const DOS_DATE = (1 << 5) | 1;
/** Regular file, rw-r--r--, in the "external attributes" of an entry made on Unix. */
const UNIX_FILE = (0o100644 << 16) >>> 0;
const MADE_BY_UNIX = (3 << 8) | 20;
const VERSION_NEEDED = 20;

function header(size: number, fill: (view: DataView) => void): Uint8Array {
  const bytes = new Uint8Array(size);
  fill(new DataView(bytes.buffer));
  return bytes;
}

/** Packs every file under `dir`, with paths relative to it. */
export function zipDirectory(dir: string): Uint8Array {
  const names = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(dir.length + 1)
        .replaceAll('\\', '/'),
    )
    .sort();

  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const name of names) {
    const path = new TextEncoder().encode(name);
    const content = readFileSync(join(dir, name));
    const packed = deflateRawSync(content);
    const crc = crc32(content);

    const local = header(30, (v) => {
      v.setUint32(0, 0x04034b50, true);
      v.setUint16(4, VERSION_NEEDED, true);
      v.setUint16(8, DEFLATE, true);
      v.setUint16(12, DOS_DATE, true);
      v.setUint32(14, crc, true);
      v.setUint32(18, packed.length, true);
      v.setUint32(22, content.length, true);
      v.setUint16(26, path.length, true);
    });
    central.push(
      header(46, (v) => {
        v.setUint32(0, 0x02014b50, true);
        v.setUint16(4, MADE_BY_UNIX, true);
        v.setUint16(6, VERSION_NEEDED, true);
        v.setUint16(10, DEFLATE, true);
        v.setUint16(14, DOS_DATE, true);
        v.setUint32(16, crc, true);
        v.setUint32(20, packed.length, true);
        v.setUint32(24, content.length, true);
        v.setUint16(28, path.length, true);
        v.setUint32(38, UNIX_FILE, true);
        v.setUint32(42, offset, true);
      }),
      path,
    );
    parts.push(local, path, packed);
    offset += local.length + path.length + packed.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = header(22, (v) => {
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, names.length, true);
    v.setUint16(10, names.length, true);
    v.setUint32(12, centralSize, true);
    v.setUint32(16, offset, true);
  });
  return Buffer.concat([...parts, ...central, end]);
}
