import { describe, expect, test } from 'bun:test';
import {
  base32Decode,
  base32Encode,
  buildTotpUri,
  parseTotp,
  type TotpConfig,
  totpCode,
  totpRemaining,
  utf8Encode,
  verifyTotp,
} from '../src/index.ts';

// RFC 6238 appendix B
const SEEDS = {
  SHA1: utf8Encode('12345678901234567890'),
  SHA256: utf8Encode('12345678901234567890123456789012'),
  SHA512: utf8Encode('1234567890123456789012345678901234567890123456789012345678901234'),
} as const;
const VECTORS: [number, string, keyof typeof SEEDS][] = [
  [59, '94287082', 'SHA1'],
  [59, '46119246', 'SHA256'],
  [59, '90693936', 'SHA512'],
  [1111111109, '07081804', 'SHA1'],
  [1111111109, '68084774', 'SHA256'],
  [1111111109, '25091201', 'SHA512'],
  [1234567890, '89005924', 'SHA1'],
  [2000000000, '69279037', 'SHA1'],
  [20000000000, '65353130', 'SHA1'],
];

describe('totp', () => {
  test.each(VECTORS)('RFC 6238 at %i → %s (%s)', async (time, code, algorithm) => {
    const config: TotpConfig = { kind: 'totp', secret: SEEDS[algorithm], algorithm, digits: 8, period: 30 };
    expect(await totpCode(config, time * 1000)).toBe(code);
  });

  test('base32 round trip, case and spaces tolerated', () => {
    const bytes = Uint8Array.from({ length: 20 }, (_, i) => i * 13);
    const text = base32Encode(bytes);
    expect(base32Decode(text.toLowerCase().replace(/(.{4})/g, '$1 '))).toEqual(bytes);
  });

  test('parses otpauth URIs', () => {
    const c = parseTotp(
      'otpauth://totp/ACME%20Co:john@example.com?secret=JBSWY3DPEHPK3PXP&issuer=ACME%20Co&algorithm=SHA256&digits=8&period=60',
    );
    expect(c).toMatchObject({
      kind: 'totp',
      algorithm: 'SHA256',
      digits: 8,
      period: 60,
      issuer: 'ACME Co',
      account: 'john@example.com',
    });
  });

  test('parses a bare secret and steam values', () => {
    expect(parseTotp('jbsw y3dp ehpk 3pxp')).toMatchObject({ kind: 'totp', digits: 6, period: 30 });
    expect(parseTotp('steam://JBSWY3DPEHPK3PXP').kind).toBe('steam');
  });

  test('refuses HOTP and garbage', () => {
    expect(() => parseTotp('otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1')).toThrow();
    expect(() => parseTotp('not a secret!')).toThrow();
  });

  test('steam codes are 5 characters of the steam alphabet', async () => {
    const code = await totpCode(parseTotp('steam://JBSWY3DPEHPK3PXP'), 1_700_000_000_000);
    expect(code).toMatch(/^[23456789BCDFGHJKMNPQRTVWXY]{5}$/);
  });

  test('remaining seconds', () => {
    expect(totpRemaining({ period: 30 }, 59_000)).toBe(1);
    expect(totpRemaining({ period: 30 }, 60_000)).toBe(30);
  });

  test('verifyTotp accepts ±1 step and returns the counter', async () => {
    const secret = SEEDS.SHA1;
    const config: TotpConfig = { kind: 'totp', secret, algorithm: 'SHA1', digits: 6, period: 30 };
    const now = 1_700_000_000_000;
    const previous = await totpCode(config, now - 30_000);
    expect(await verifyTotp(secret, previous, now)).toBe(Math.floor(now / 30_000) - 1);
    const old = await totpCode(config, now - 90_000);
    expect(await verifyTotp(secret, old, now)).toBeNull();
    expect(await verifyTotp(secret, 'abcdef', now)).toBeNull();
  });

  test('buildTotpUri parses back', () => {
    const secret = Uint8Array.from({ length: 20 }, (_, i) => i);
    const uri = buildTotpUri({ secret, issuer: 'Arx', account: 'me@example.com' });
    expect(parseTotp(uri)).toMatchObject({ issuer: 'Arx', account: 'me@example.com', secret });
  });
});
