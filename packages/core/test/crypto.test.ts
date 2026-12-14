import { describe, expect, test } from 'bun:test';
import type { KdfParams } from '@arx/shared';
import {
  createAccountKeys,
  DecryptionError,
  derivePasswordKeys,
  fromB64Url,
  itemAad,
  rewrapUserKey,
  SymmetricKey,
  toB64Url,
  unwrapUserKey,
  utf8Encode,
  WeakKdfError,
  WrongPasswordError,
} from '../src/index.ts';

export const FAST_KDF: KdfParams = { type: 'argon2id', iterations: 2, memoryKiB: 32 * 1024, parallelism: 1 };

describe('base64url', () => {
  test('round-trips every byte value and length', () => {
    for (let n = 0; n < 70; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
      const text = toB64Url(bytes);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(fromB64Url(text)).toEqual(bytes);
    }
  });

  test('rejects garbage', () => {
    expect(() => fromB64Url('ab$c')).toThrow();
  });
});

describe('SymmetricKey', () => {
  test('encrypts and decrypts with the same AAD', async () => {
    const key = await SymmetricKey.generate();
    const enc = await key.encrypt(utf8Encode('секрет'), 'ctx');
    expect(enc).toMatch(/^1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(new TextDecoder().decode(await key.decrypt(enc, 'ctx'))).toBe('секрет');
  });

  test('a different AAD fails (ciphertext moved to another record)', async () => {
    const key = await SymmetricKey.generate();
    const enc = await key.encryptJson({ a: 1 }, itemAad('u1', 'i1'));
    await expect(key.decryptJson(enc, itemAad('u1', 'i2'))).rejects.toBeInstanceOf(DecryptionError);
  });

  test('tampering is detected', async () => {
    const key = await SymmetricKey.generate();
    const enc = await key.encryptJson({ a: 1 }, 'x');
    const last = enc.at(-2) === 'A' ? 'B' : 'A';
    await expect(key.decrypt(`${enc.slice(0, -2)}${last}${enc.at(-1)}`, 'x')).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  test('the same plaintext encrypts differently every time', async () => {
    const key = await SymmetricKey.generate();
    const a = await key.encryptJson('v', 'x');
    const b = await key.encryptJson('v', 'x');
    expect(a).not.toBe(b);
  });

  test('non-extractable keys refuse export', async () => {
    const key = await SymmetricKey.generate();
    expect(() => key.exportRaw()).toThrow();
  });
});

describe('account keys', () => {
  test('the password unwraps the user key; a wrong one does not', async () => {
    const keys = await createAccountKeys('correct horse', FAST_KDF);
    const { authKey, wrapKey } = await derivePasswordKeys('correct horse', keys.salt, keys.kdf);
    expect(authKey).toBe(keys.authKey);
    const userKey = await unwrapUserKey(wrapKey, keys.protectedUserKey);
    expect(userKey.exportRaw()).toEqual(keys.userKey.exportRaw());

    const wrong = await derivePasswordKeys('correct horsE', keys.salt, keys.kdf);
    expect(wrong.authKey).not.toBe(keys.authKey);
    await expect(unwrapUserKey(wrong.wrapKey, keys.protectedUserKey)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });

  test('the auth key does not decrypt anything (independent of the wrap key)', async () => {
    const keys = await createAccountKeys('pw-1', FAST_KDF);
    const asKey = await SymmetricKey.import(fromB64Url(keys.authKey));
    await expect(asKey.decrypt(keys.protectedUserKey, 'arx/v1/user-key')).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  test('NFC normalisation: composed and decomposed forms are the same password', async () => {
    const keys = await createAccountKeys('café', FAST_KDF);
    const other = await derivePasswordKeys('café', keys.salt, keys.kdf);
    expect(other.authKey).toBe(keys.authKey);
  });

  test('rewrap keeps the user key and changes salt and auth key', async () => {
    const keys = await createAccountKeys('old', FAST_KDF);
    const next = await rewrapUserKey(keys.userKey, 'new', FAST_KDF);
    expect(next.salt).not.toBe(keys.salt);
    const { wrapKey } = await derivePasswordKeys('new', next.salt, next.kdf);
    expect((await unwrapUserKey(wrapKey, next.protectedUserKey)).exportRaw()).toEqual(
      keys.userKey.exportRaw(),
    );
  });

  test('weak KDF parameters are refused before any work', async () => {
    const weak = { type: 'argon2id', iterations: 1, memoryKiB: 1024, parallelism: 1 } as KdfParams;
    await expect(derivePasswordKeys('x', toB64Url(new Uint8Array(16)), weak)).rejects.toBeInstanceOf(
      WeakKdfError,
    );
  });
});
