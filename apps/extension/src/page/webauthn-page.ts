/**
 * MAIN-world shim (top frame, document_start): routes `navigator.credentials.create/get` for public-key
 * credentials through Arx, and falls back to the browser when Arx answers `fallback`.
 *
 * This file runs with the page's privileges and holds no secrets: it converts options to JSON, posts them
 * to the content script and turns the JSON answer back into PublicKeyCredential-shaped objects. Requests
 * with `mediation: 'conditional'` (passkey autofill in the browser's own UI) are left to the browser.
 *
 * Self-contained on purpose (no imports at runtime): it is bundled as a classic script.
 */
import type { PageRequest, PageResponse } from '../shared/messages.ts';

(() => {
  const CHANNEL = 'arx-webauthn-v1';
  const container = navigator.credentials;
  if (!container || typeof window.PublicKeyCredential !== 'function') return;

  const nativeCreate = container.create.bind(container);
  const nativeGet = container.get.bind(container);
  const PKC = window.PublicKeyCredential;
  const nativeUvpaa = PKC.isUserVerifyingPlatformAuthenticatorAvailable?.bind(PKC);
  const nativeCapabilities = (
    PKC as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }
  ).getClientCapabilities?.bind(PKC);

  // ----------------------------------------------------------------------------------- base64url helpers

  const toB64Url = (data: BufferSource): string => {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] as number);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  const fromB64Url = (s: string): ArrayBuffer => {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  };

  const isBuffer = (v: unknown): v is BufferSource => v instanceof ArrayBuffer || ArrayBuffer.isView(v);

  // ------------------------------------------------------------------------------------ messaging

  type Result = PageResponse['result'];
  const waiting = new Map<string, (r: Result) => void>();

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data as PageResponse | null;
    if (!d || d.channel !== CHANNEL || d.dir !== 'to-page' || typeof d.id !== 'string') return;
    const resolve = waiting.get(d.id);
    if (resolve) {
      waiting.delete(d.id);
      resolve(d.result);
    }
  });

  // '/' = this document's origin: only listeners in this same window can receive it.
  const post = (message: PageRequest) => window.postMessage(message, '/');

  function ask(request: PageRequest, signal?: AbortSignal | null): Promise<Result> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        waiting.delete(request.id);
        post({ channel: CHANNEL, dir: 'to-cs', id: request.id, kind: 'abort' });
        reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting.set(request.id, (r) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      });
      post(request);
    });
  }

  const newId = () => crypto.randomUUID();

  // --------------------------------------------------------------------------------- options → JSON

  function descriptors(list: readonly PublicKeyCredentialDescriptor[] | undefined) {
    return (list ?? []).map((c) => ({
      id: toB64Url(c.id),
      type: c.type,
      ...(c.transports ? { transports: [...c.transports] } : {}),
    }));
  }

  function extensionsJson(ext: AuthenticationExtensionsClientInputs | undefined): Record<string, unknown> {
    // Only extensions Arx implements; others (prf, largeBlob...) are simply not reported back.
    return ext && (ext as { credProps?: boolean }).credProps ? { credProps: true } : {};
  }

  function creationJson(pk: PublicKeyCredentialCreationOptions) {
    if (!isBuffer(pk.challenge) || !isBuffer(pk.user?.id)) return null;
    return {
      rp: { id: pk.rp?.id, name: pk.rp?.name },
      user: { id: toB64Url(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
      challenge: toB64Url(pk.challenge),
      pubKeyCredParams: (pk.pubKeyCredParams ?? []).map((p) => ({ type: p.type, alg: p.alg })),
      timeout: pk.timeout,
      excludeCredentials: descriptors(pk.excludeCredentials),
      authenticatorSelection: pk.authenticatorSelection ? { ...pk.authenticatorSelection } : undefined,
      attestation: pk.attestation,
      extensions: extensionsJson(pk.extensions),
    };
  }

  function requestJson(pk: PublicKeyCredentialRequestOptions) {
    if (!isBuffer(pk.challenge)) return null;
    return {
      challenge: toB64Url(pk.challenge),
      timeout: pk.timeout,
      rpId: pk.rpId,
      allowCredentials: descriptors(pk.allowCredentials),
      userVerification: pk.userVerification,
      extensions: extensionsJson(pk.extensions),
    };
  }

  // ------------------------------------------------------------------------------- JSON → credential

  type RegJson = {
    id: string;
    rawId: string;
    response: {
      clientDataJSON: string;
      attestationObject: string;
      authenticatorData: string;
      transports: string[];
      publicKey: string;
      publicKeyAlgorithm: number;
    };
    clientExtensionResults: Record<string, unknown>;
  };
  type AuthJson = {
    id: string;
    rawId: string;
    response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
    clientExtensionResults: Record<string, unknown>;
  };

  const values = (props: Record<string, unknown>): PropertyDescriptorMap =>
    Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { value: v, enumerable: true }]));

  function credential(json: RegJson | AuthJson, response: object): PublicKeyCredential {
    const cred = Object.create(PKC.prototype) as PublicKeyCredential;
    Object.defineProperties(
      cred,
      values({
        id: json.id,
        rawId: fromB64Url(json.rawId),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        response,
        getClientExtensionResults: () => structuredClone(json.clientExtensionResults),
        toJSON: () => ({ ...structuredClone(json), type: 'public-key', authenticatorAttachment: 'platform' }),
      }),
    );
    return cred;
  }

  function registration(json: RegJson): PublicKeyCredential {
    const r = json.response;
    const response = Object.create(AuthenticatorAttestationResponse.prototype);
    Object.defineProperties(
      response,
      values({
        clientDataJSON: fromB64Url(r.clientDataJSON),
        attestationObject: fromB64Url(r.attestationObject),
        getTransports: () => [...r.transports],
        getAuthenticatorData: () => fromB64Url(r.authenticatorData),
        getPublicKey: () => fromB64Url(r.publicKey),
        getPublicKeyAlgorithm: () => r.publicKeyAlgorithm,
      }),
    );
    return credential(json, response);
  }

  function assertion(json: AuthJson): PublicKeyCredential {
    const r = json.response;
    const response = Object.create(AuthenticatorAssertionResponse.prototype);
    Object.defineProperties(
      response,
      values({
        clientDataJSON: fromB64Url(r.clientDataJSON),
        authenticatorData: fromB64Url(r.authenticatorData),
        signature: fromB64Url(r.signature),
        userHandle: r.userHandle ? fromB64Url(r.userHandle) : null,
      }),
    );
    return credential(json, response);
  }

  function fail(result: Result): never {
    const r = result as { name?: string; message?: string };
    throw new DOMException(
      r.message ?? 'The operation either timed out or was not allowed.',
      r.name ?? 'NotAllowedError',
    );
  }

  // ------------------------------------------------------------------------------------- overrides

  async function create(options?: CredentialCreationOptions): Promise<Credential | null> {
    const pk = options?.publicKey;
    const mediation = (options as { mediation?: string } | undefined)?.mediation;
    if (!pk || mediation === 'conditional') return nativeCreate(options);
    const json = creationJson(pk);
    if (!json) return nativeCreate(options);
    const result = await ask(
      { channel: CHANNEL, dir: 'to-cs', id: newId(), kind: 'create', options: json },
      options?.signal,
    );
    if (result.kind === 'fallback') return nativeCreate(options);
    if (result.kind !== 'ok') return fail(result);
    return registration(result.response as RegJson);
  }

  async function get(options?: CredentialRequestOptions): Promise<Credential | null> {
    const pk = options?.publicKey;
    if (!pk || options?.mediation === 'conditional' || options?.mediation === 'silent')
      return nativeGet(options);
    const json = requestJson(pk);
    if (!json) return nativeGet(options);
    const result = await ask(
      { channel: CHANNEL, dir: 'to-cs', id: newId(), kind: 'get', options: json },
      options?.signal,
    );
    if (result.kind === 'fallback') return nativeGet(options);
    if (result.kind !== 'ok') return fail(result);
    return assertion(result.response as AuthJson);
  }

  let availability: Promise<boolean> | null = null;
  function arxAvailable(): Promise<boolean> {
    // Never let a feature probe hang: without an answer, Arx is not there.
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500));
    availability ??= Promise.race([
      ask({ channel: CHANNEL, dir: 'to-cs', id: newId(), kind: 'available' }).then(
        (r) => r.kind === 'available' && r.available,
        () => false,
      ),
      timeout,
    ]);
    return availability;
  }

  const define = (target: object, name: string, value: unknown) =>
    Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });

  define(container, 'create', create);
  define(container, 'get', get);
  define(PKC, 'isUserVerifyingPlatformAuthenticatorAvailable', async () => {
    if (await arxAvailable()) return true;
    return nativeUvpaa ? nativeUvpaa() : false;
  });
  if (nativeCapabilities) {
    define(PKC, 'getClientCapabilities', async () => {
      const caps = await nativeCapabilities();
      if (!(await arxAvailable())) return caps;
      return { ...caps, passkeyPlatformAuthenticator: true, userVerifyingPlatformAuthenticator: true };
    });
  }
})();
