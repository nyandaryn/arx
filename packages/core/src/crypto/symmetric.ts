/**
 * AES-256-GCM with a random 96-bit IV and caller-chosen associated data.
 *
 * Wire format (`EncString`): `1.<base64url iv>.<base64url ciphertext||tag>`. The leading `1` is the format
 * version. The AAD is never stored: the reader must know the context (which record, which account) and
 * pass the same string, so a ciphertext moved to another record fails to decrypt.
 */
import { type Bytes, fromB64Url, randomBytes, toB64Url, utf8Decode, utf8Encode } from './bytes.ts';

const IV_LENGTH = 12;
const KEY_LENGTH = 32;
const VERSION = '1';

export class DecryptionError extends Error {
  constructor(message = 'decryption failed') {
    super(message);
    this.name = 'DecryptionError';
  }
}

export class SymmetricKey {
  private constructor(
    private readonly cryptoKey: CryptoKey,
    /** Present only when the key must be exportable (the user key, which an extension keeps per session). */
    private readonly raw: Bytes | null,
  ) {}

  static async import(raw: Uint8Array, opts: { extractable?: boolean } = {}): Promise<SymmetricKey> {
    if (raw.length !== KEY_LENGTH) throw new Error(`key must be ${KEY_LENGTH} bytes`);
    const copy = new Uint8Array(raw);
    const key = await crypto.subtle.importKey('raw', copy, { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt',
    ]);
    if (opts.extractable) return new SymmetricKey(key, copy);
    copy.fill(0);
    return new SymmetricKey(key, null);
  }

  static async generate(opts: { extractable?: boolean } = {}): Promise<SymmetricKey> {
    const raw = randomBytes(KEY_LENGTH);
    try {
      return await SymmetricKey.import(raw, opts);
    } finally {
      raw.fill(0);
    }
  }

  /** A copy of the key bytes. Throws for keys imported without `extractable`. */
  exportRaw(): Bytes {
    if (!this.raw) throw new Error('key is not extractable');
    return new Uint8Array(this.raw);
  }

  async encrypt(plaintext: Uint8Array, aad: string): Promise<string> {
    const iv = randomBytes(IV_LENGTH);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8Encode(aad) },
      this.cryptoKey,
      new Uint8Array(plaintext),
    );
    return `${VERSION}.${toB64Url(iv)}.${toB64Url(new Uint8Array(ct))}`;
  }

  async decrypt(enc: string, aad: string): Promise<Bytes> {
    const parts = enc.split('.');
    if (parts.length !== 3 || parts[0] !== VERSION) throw new DecryptionError('unsupported EncString');
    let iv: Bytes;
    let ct: Bytes;
    try {
      iv = fromB64Url(parts[1] as string);
      ct = fromB64Url(parts[2] as string);
    } catch {
      throw new DecryptionError('malformed EncString');
    }
    if (iv.length !== IV_LENGTH) throw new DecryptionError('malformed EncString');
    try {
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: utf8Encode(aad) },
        this.cryptoKey,
        ct,
      );
      return new Uint8Array(pt);
    } catch {
      throw new DecryptionError();
    }
  }

  async encryptJson(value: unknown, aad: string): Promise<string> {
    return this.encrypt(utf8Encode(JSON.stringify(value)), aad);
  }

  async decryptJson(enc: string, aad: string): Promise<unknown> {
    const bytes = await this.decrypt(enc, aad);
    try {
      return JSON.parse(utf8Decode(bytes));
    } finally {
      bytes.fill(0);
    }
  }
}
