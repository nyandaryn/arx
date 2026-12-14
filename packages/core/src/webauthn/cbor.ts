/**
 * The subset of CBOR (RFC 8949) WebAuthn needs: integers, byte and text strings, arrays, maps.
 * Encoding keeps map insertion order; callers insert keys in CTAP2 canonical order.
 */
import { type Bytes, concatBytes, utf8Decode, utf8Encode } from '../crypto/bytes.ts';

export type CborValue =
  | number
  | string
  | Uint8Array
  | CborValue[]
  | Map<CborValue, CborValue>
  | boolean
  | null;

function head(major: number, length: number): Bytes {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 0x100) return Uint8Array.of((major << 5) | 24, length);
  if (length < 0x10000) return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
  if (length < 0x100000000) {
    const out = new Uint8Array(5);
    out[0] = (major << 5) | 26;
    new DataView(out.buffer).setUint32(1, length);
    return out;
  }
  throw new Error('CBOR length too large');
}

export function cborEncode(value: CborValue): Bytes {
  if (value === null) return Uint8Array.of(0xf6);
  if (value === true) return Uint8Array.of(0xf5);
  if (value === false) return Uint8Array.of(0xf4);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('only integers are supported');
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = utf8Encode(value);
    return concatBytes(head(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concatBytes(head(2, value.length), value);
  if (Array.isArray(value)) return concatBytes(head(4, value.length), ...value.map(cborEncode));
  if (value instanceof Map) {
    const parts: Uint8Array[] = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cborEncode(k), cborEncode(v));
    return concatBytes(...parts);
  }
  throw new Error('unsupported CBOR value');
}

/** Decodes one item; returns it and the number of bytes consumed. */
export function cborDecode(data: Uint8Array, offset = 0): { value: CborValue; length: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = offset;
  const readLength = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) return data[pos++] as number;
    if (info === 25) {
      const v = view.getUint16(pos);
      pos += 2;
      return v;
    }
    if (info === 26) {
      const v = view.getUint32(pos);
      pos += 4;
      return v;
    }
    throw new Error('unsupported CBOR length');
  };
  const item = (): CborValue => {
    const initial = data[pos++];
    if (initial === undefined) throw new Error('truncated CBOR');
    const major = initial >> 5;
    const info = initial & 0x1f;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error('unsupported CBOR simple value');
    }
    const length = readLength(info);
    switch (major) {
      case 0:
        return length;
      case 1:
        return -1 - length;
      case 2: {
        const out = data.slice(pos, pos + length);
        pos += length;
        return out;
      }
      case 3: {
        const out = utf8Decode(data.subarray(pos, pos + length));
        pos += length;
        return out;
      }
      case 4:
        return Array.from({ length }, item);
      case 5: {
        const map = new Map<CborValue, CborValue>();
        for (let i = 0; i < length; i++) {
          const k = item();
          map.set(k, item());
        }
        return map;
      }
      default:
        throw new Error('unsupported CBOR type');
    }
  };
  const value = item();
  return { value, length: pos - offset };
}
