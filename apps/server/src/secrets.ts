/** Server-side secrets: the instance key, session tokens, invite and recovery codes. */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { base32Encode, fromB64Url, randomBytes, toB64Url, toHex } from '@arx/core';

/** 32 random bytes kept in the data directory; used to derive fake prelogin salts. */
export function loadOrCreateServerKey(dataDir: string): Uint8Array {
  const path = join(dataDir, 'server.key');
  if (existsSync(path)) {
    const key = fromB64Url(readFileSync(path, 'utf8').trim());
    if (key.length !== 32) throw new Error(`${path} is corrupt`);
    return key;
  }
  const key = randomBytes(32);
  writeFileSync(path, `${toB64Url(key)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(path, 0o600);
  return key;
}

export function sha256Hex(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

export function hmacSha256(key: Uint8Array, text: string): Uint8Array {
  return new Uint8Array(new Bun.CryptoHasher('sha256', key).update(text).digest().buffer);
}

export function newSessionToken(): string {
  return `arx_${toB64Url(randomBytes(32))}`;
}

export function newId(): string {
  return crypto.randomUUID();
}

/** `XXXXX-XXXXX-XXXXX-XXXXX`, 100 bits. Stored as SHA-256 (high entropy, so no slow hash needed). */
export function newRecoveryCode(): string {
  return base32Encode(randomBytes(13)).slice(0, 20).match(/.{5}/g)?.join('-') as string;
}

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function newInviteCode(): string {
  return toHex(randomBytes(16));
}

/**
 * The server stores a hash of the client's auth key, so a database leak does not let anyone log in.
 * The auth key is already the output of Argon2id on the client; this is a second, cheaper layer.
 */
export function hashAuthKey(authKey: string): Promise<string> {
  return Bun.password.hash(authKey, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 });
}

export function verifyAuthKey(authKey: string, hash: string): Promise<boolean> {
  return Bun.password.verify(authKey, hash);
}
