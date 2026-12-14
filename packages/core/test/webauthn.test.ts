import { describe, expect, test } from 'bun:test';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import {
  type CborValue,
  type CreationOptionsJSON,
  canCreate,
  cborDecode,
  cborEncode,
  createCredential,
  fromB64Url,
  getAssertion,
  randomBytes,
  rawSignatureToDer,
  selectCredentials,
  toB64Url,
  WebAuthnError,
} from '../src/index.ts';

const ORIGIN = 'https://login.example.com';

function creationOptions(over: Partial<CreationOptionsJSON> = {}): CreationOptionsJSON {
  return {
    rp: { id: 'example.com', name: 'Example' },
    user: { id: toB64Url(randomBytes(16)), name: 'alice@example.com', displayName: 'Alice' },
    challenge: toB64Url(randomBytes(32)),
    pubKeyCredParams: [
      { type: 'public-key', alg: -8 },
      { type: 'public-key', alg: -7 },
    ],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    attestation: 'none',
    extensions: { credProps: true },
    ...over,
  };
}

describe('cbor', () => {
  test('round trip', () => {
    const value = new Map<CborValue, CborValue>([
      [1, 2],
      [-7, 'x'],
      ['k', Uint8Array.of(1, 2, 3)],
      ['arr', [1, 300, 70000, -500]],
    ]);
    const { value: back } = cborDecode(cborEncode(value));
    expect(back).toEqual(value);
  });
});

describe('authenticator', () => {
  test('registration and assertion verify with @simplewebauthn/server', async () => {
    const options = creationOptions();
    const { passkey, response } = await createCredential(ORIGIN, options, {
      existing: [],
      userVerified: true,
    });
    expect(response.clientExtensionResults).toEqual({ credProps: { rk: true } });

    const reg = await verifyRegistrationResponse({
      response,
      expectedChallenge: options.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: 'example.com',
      requireUserVerification: true,
    });
    expect(reg.verified).toBe(true);
    if (!reg.verified) return;
    expect(reg.registrationInfo.aaguid).toBe('39183f26-6ab9-4fb9-8a1b-78646050b1d9');
    expect(reg.registrationInfo.credentialDeviceType).toBe('multiDevice');
    expect(reg.registrationInfo.credentialBackedUp).toBe(true);
    expect(reg.registrationInfo.credential.id).toBe(passkey.credentialId);

    for (let i = 0; i < 3; i++) {
      const challenge = toB64Url(randomBytes(32));
      const assertion = await getAssertion(ORIGIN, { challenge, rpId: 'example.com' }, passkey, {
        userVerified: true,
      });
      expect(assertion.response.userHandle).toBe(passkey.userHandle);
      const auth = await verifyAuthenticationResponse({
        response: assertion,
        expectedChallenge: challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: 'example.com',
        credential: reg.registrationInfo.credential,
        requireUserVerification: true,
      });
      expect(auth.verified).toBe(true);
    }
  });

  test('rp.id defaults to the origin host', async () => {
    const options = creationOptions({ rp: { name: 'x' } });
    const { passkey } = await createCredential(ORIGIN, options, { existing: [], userVerified: false });
    expect(passkey.rpId).toBe('login.example.com');
  });

  test('refuses foreign RP IDs', async () => {
    const options = creationOptions({ rp: { id: 'evil.com', name: 'x' } });
    const err = await createCredential(ORIGIN, options, { existing: [], userVerified: true }).catch((e) => e);
    expect(err).toBeInstanceOf(WebAuthnError);
    expect(err.domName).toBe('SecurityError');
  });

  test('excludeCredentials → InvalidStateError', async () => {
    const first = await createCredential(ORIGIN, creationOptions(), { existing: [], userVerified: true });
    const options = creationOptions({
      excludeCredentials: [{ id: first.passkey.credentialId, type: 'public-key' }],
    });
    const err = await createCredential(ORIGIN, options, {
      existing: [first.passkey],
      userVerified: true,
    }).catch((e) => e);
    expect(err.domName).toBe('InvalidStateError');
  });

  test('canCreate leaves security-key-only and non-ES256 requests to the browser', () => {
    expect(
      canCreate(creationOptions({ authenticatorSelection: { authenticatorAttachment: 'cross-platform' } })),
    ).toBe(false);
    expect(canCreate(creationOptions({ pubKeyCredParams: [{ type: 'public-key', alg: -257 }] }))).toBe(false);
    expect(canCreate(creationOptions({ pubKeyCredParams: [] }))).toBe(true);
  });

  test('selectCredentials honours allowCredentials and discoverability', async () => {
    const a = await createCredential(ORIGIN, creationOptions(), { existing: [], userVerified: true });
    const b = await createCredential(ORIGIN, creationOptions(), { existing: [], userVerified: true });
    const refs = [{ passkey: a.passkey }, { passkey: { ...b.passkey, discoverable: false } }];
    expect(selectCredentials('example.com', { challenge: 'AA' }, refs)).toHaveLength(1);
    const allow = { challenge: 'AA', allowCredentials: [{ id: b.passkey.credentialId, type: 'public-key' }] };
    expect(selectCredentials('example.com', allow, refs).map((r) => r.passkey.credentialId)).toEqual([
      b.passkey.credentialId,
    ]);
    expect(selectCredentials('other.com', { challenge: 'AA' }, refs)).toHaveLength(0);
  });

  test('DER encoding pads high bits and strips leading zeros', () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x80;
    raw[33] = 0x01;
    const der = rawSignatureToDer(raw);
    expect(der[0]).toBe(0x30);
    expect(der[2]).toBe(0x02);
    expect(der[3]).toBe(33); // r: 0x00 pad + 32 bytes
    expect(der[4]).toBe(0x00);
    const sOffset = 4 + 33;
    expect(der[sOffset]).toBe(0x02);
    expect(der[sOffset + 1]).toBe(31); // s: leading zero stripped
    expect(fromB64Url(toB64Url(der))).toEqual(der);
  });
});
