/**
 * Master password → master key (Argon2id) → purpose keys (HKDF-SHA256).
 *
 *   masterKey = Argon2id(NFC(password), salt, kdf)              never leaves the client
 *   authKey   = HKDF(masterKey, info "arx/v1/auth")             sent to the server to log in
 *   wrapKey   = HKDF(masterKey, info "arx/v1/wrap")             decrypts the protected user key
 *
 * The server stores a hash of `authKey` and can learn nothing about `wrapKey` from it (independent HKDF
 * outputs), so knowing what the server knows does not help decrypt the vault.
 */
import { type KdfParams, MIN_KDF } from '@arx/shared';
import { argon2id } from 'hash-wasm';
import { type Bytes, utf8Encode } from './bytes.ts';
import { SymmetricKey } from './symmetric.ts';

export class WeakKdfError extends Error {
  constructor(kdf: KdfParams) {
    super(`KDF parameters below the minimum: ${JSON.stringify(kdf)}`);
    this.name = 'WeakKdfError';
  }
}

/** Refuses KDF parameters a hostile or broken server might send to make the auth key cheap to brute-force. */
export function assertKdfStrength(kdf: KdfParams): void {
  if (
    kdf.type !== 'argon2id' ||
    kdf.iterations < MIN_KDF.iterations ||
    kdf.memoryKiB < MIN_KDF.memoryKiB ||
    kdf.parallelism < MIN_KDF.parallelism
  ) {
    throw new WeakKdfError(kdf);
  }
}

export function normalizePassword(password: string): string {
  return password.normalize('NFC');
}

export async function deriveMasterKey(password: string, salt: Uint8Array, kdf: KdfParams): Promise<Bytes> {
  assertKdfStrength(kdf);
  const out = await argon2id({
    password: utf8Encode(normalizePassword(password)),
    salt,
    iterations: kdf.iterations,
    memorySize: kdf.memoryKiB,
    parallelism: kdf.parallelism,
    hashLength: 32,
    outputType: 'binary',
  });
  const key = new Uint8Array(out);
  out.fill(0);
  return key;
}

export async function hkdf(ikm: Uint8Array, info: string, length = 32): Promise<Bytes> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8Encode(info) },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function deriveAuthKey(masterKey: Uint8Array): Promise<Bytes> {
  return hkdf(masterKey, 'arx/v1/auth');
}

export async function deriveWrapKey(masterKey: Uint8Array): Promise<SymmetricKey> {
  const raw = await hkdf(masterKey, 'arx/v1/wrap');
  try {
    return await SymmetricKey.import(raw);
  } finally {
    raw.fill(0);
  }
}
