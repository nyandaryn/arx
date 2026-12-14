/**
 * TOTP (RFC 6238) and Steam Guard codes, otpauth:// parsing.
 * Has no dependencies besides WebCrypto, so the server imports it to check account 2FA codes.
 */
import { type Bytes, toBytes } from './crypto/bytes.ts';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface TotpConfig {
  kind: 'totp' | 'steam';
  secret: Bytes;
  algorithm: TotpAlgorithm;
  digits: number;
  period: number;
  issuer?: string;
  account?: string;
}

export class TotpParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TotpParseError';
  }
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEAM_CHARS = '23456789BCDFGHJKMNPQRTVWXY';

export function base32Decode(input: string): Bytes {
  const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) throw new TotpParseError('secret is not valid base32');
  const out = new Uint8Array(Math.floor((clean.length * 5) / 8));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of clean) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return out;
}

export function base32Encode(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function parseAlgorithm(value: string | null): TotpAlgorithm {
  const v = (value ?? 'SHA1').toUpperCase().replace('-', '');
  if (v === 'SHA1' || v === 'SHA256' || v === 'SHA512') return v;
  throw new TotpParseError(`unsupported algorithm ${value}`);
}

function parseIntParam(
  value: string | null,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new TotpParseError(`invalid ${name}`);
  return n;
}

/**
 * Accepts an `otpauth://totp/...` URI, a `steam://SECRET` value or a bare base32 secret
 * (spaces and dashes allowed, as services usually print them).
 */
export function parseTotp(input: string): TotpConfig {
  const text = input.trim();
  if (!text) throw new TotpParseError('empty');

  const steam = /^steam:\/\/(.+)$/i.exec(text);
  if (steam) {
    return {
      kind: 'steam',
      secret: base32Decode(steam[1] as string),
      algorithm: 'SHA1',
      digits: 5,
      period: 30,
    };
  }

  const uri = /^otpauth:\/\/([a-z]+)\/([^?#]*)(?:\?([^#]*))?/i.exec(text);
  if (uri) {
    const type = (uri[1] as string).toLowerCase();
    if (type !== 'totp') throw new TotpParseError(`unsupported OTP type ${type}`);
    const params = new URLSearchParams(uri[3] ?? '');
    const secret = params.get('secret');
    if (!secret) throw new TotpParseError('otpauth URI has no secret');
    let label = '';
    try {
      label = decodeURIComponent(uri[2] as string);
    } catch {
      label = uri[2] as string;
    }
    const colon = label.indexOf(':');
    const labelIssuer = colon >= 0 ? label.slice(0, colon).trim() : '';
    const account = (colon >= 0 ? label.slice(colon + 1) : label).trim();
    const issuer = params.get('issuer')?.trim() || labelIssuer;
    const isSteam = params.get('encoder')?.toLowerCase() === 'steam' || issuer.toLowerCase() === 'steam';
    return {
      kind: isSteam ? 'steam' : 'totp',
      secret: base32Decode(secret),
      algorithm: parseAlgorithm(params.get('algorithm')),
      digits: isSteam ? 5 : parseIntParam(params.get('digits'), 6, 6, 10, 'digits'),
      period: parseIntParam(params.get('period'), 30, 1, 600, 'period'),
      ...(issuer ? { issuer } : {}),
      ...(account ? { account } : {}),
    };
  }

  return { kind: 'totp', secret: base32Decode(text), algorithm: 'SHA1', digits: 6, period: 30 };
}

/** `true` when `input` parses; for form validation. */
export function isValidTotp(input: string): boolean {
  try {
    parseTotp(input);
    return true;
  } catch {
    return false;
  }
}

async function hotpValue(secret: Uint8Array, counter: number, algorithm: TotpAlgorithm): Promise<number> {
  const key = await crypto.subtle.importKey(
    'raw',
    toBytes(secret),
    { name: 'HMAC', hash: algorithm.replace('SHA', 'SHA-') },
    false,
    ['sign'],
  );
  const msg = new Uint8Array(8);
  const view = new DataView(msg.buffer);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const offset = (mac[mac.length - 1] as number) & 0x0f;
  return (
    (((mac[offset] as number) & 0x7f) << 24) |
    ((mac[offset + 1] as number) << 16) |
    ((mac[offset + 2] as number) << 8) |
    (mac[offset + 3] as number)
  );
}

export function totpCounter(period: number, nowMs: number): number {
  return Math.floor(nowMs / 1000 / period);
}

export async function totpCode(config: TotpConfig, nowMs = Date.now()): Promise<string> {
  const value = await hotpValue(config.secret, totpCounter(config.period, nowMs), config.algorithm);
  if (config.kind === 'steam') {
    let code = '';
    let rest = value;
    for (let i = 0; i < 5; i++) {
      code += STEAM_CHARS[rest % STEAM_CHARS.length];
      rest = Math.floor(rest / STEAM_CHARS.length);
    }
    return code;
  }
  return (value % 10 ** config.digits).toString().padStart(config.digits, '0');
}

/** Seconds until the current code expires. */
export function totpRemaining(config: Pick<TotpConfig, 'period'>, nowMs = Date.now()): number {
  return config.period - (Math.floor(nowMs / 1000) % config.period);
}

/**
 * Checks a 6-digit SHA-1/30 s code (what authenticator apps produce for account 2FA) within ±`window` steps.
 * Returns the matched counter so the caller can refuse its reuse, or `null`.
 */
export async function verifyTotp(
  secret: Uint8Array,
  code: string,
  nowMs = Date.now(),
  window = 1,
): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const current = totpCounter(30, nowMs);
  for (let step = current - window; step <= current + window; step++) {
    const value = await hotpValue(secret, step, 'SHA1');
    if ((value % 1_000_000).toString().padStart(6, '0') === code) return step;
  }
  return null;
}

export function buildTotpUri(opts: { secret: Uint8Array; issuer: string; account: string }): string {
  const label = `${encodeURIComponent(opts.issuer)}:${encodeURIComponent(opts.account)}`;
  const params = new URLSearchParams({
    secret: base32Encode(opts.secret),
    issuer: opts.issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params}`;
}
