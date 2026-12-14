/**
 * A demo website for testing the extension: a classic login form and passkey registration / sign-in
 * verified with @simplewebauthn/server. Must be served from http://localhost (a secure context, and a
 * valid RP ID for WebAuthn).
 *
 *   bun e2e/rp-site.ts [port]     manual run
 */
import {
  type AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type WebAuthnCredential,
} from '@simplewebauthn/server';

const RP_ID = 'localhost';

const html = (title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:15px system-ui;margin:40px;max-width:420px}input,button{display:block;margin:8px 0;padding:8px;width:100%;box-sizing:border-box}#status{margin-top:16px;font-weight:600}</style>
</head><body>${body}</body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Mirrors what @simplewebauthn/browser does with the credential objects a page receives.
const PASSKEY_SCRIPT = `
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb64 = (s) => { s = s.replace(/-/g,'+').replace(/_/g,'/'); return Uint8Array.from(atob(s + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0)).buffer; };
const status = (t) => { document.getElementById('status').textContent = t; };
const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })).json();

document.getElementById('register').onclick = async () => {
  try {
    const o = await post('/webauthn/register/options', { username: document.getElementById('username').value });
    const cred = await navigator.credentials.create({ publicKey: {
      ...o, challenge: unb64(o.challenge), user: { ...o.user, id: unb64(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map(c => ({ ...c, id: unb64(c.id) })),
    }});
    if (!(cred instanceof PublicKeyCredential)) throw new Error('not a PublicKeyCredential');
    const r = cred.response;
    const result = await post('/webauthn/register/verify', {
      id: cred.id, rawId: b64(cred.rawId), type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject),
        transports: r.getTransports(), publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
        publicKey: b64(r.getPublicKey()), authenticatorData: b64(r.getAuthenticatorData()),
      },
    });
    status(result.verified ? 'Passkey зарегистрирован: ' + result.username : 'Ошибка: ' + result.error);
  } catch (e) { status('Ошибка: ' + e.name + ': ' + e.message); }
};

document.getElementById('login').onclick = async () => {
  try {
    const o = await post('/webauthn/login/options');
    const cred = await navigator.credentials.get({ publicKey: { ...o, challenge: unb64(o.challenge),
      allowCredentials: (o.allowCredentials || []).map(c => ({ ...c, id: unb64(c.id) })) } });
    const r = cred.response;
    const result = await post('/webauthn/login/verify', {
      id: cred.id, rawId: b64(cred.rawId), type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: { clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData),
        signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : undefined },
    });
    status(result.verified ? 'Вошли как ' + result.username : 'Ошибка: ' + result.error);
  } catch (e) { status('Ошибка: ' + e.name + ': ' + e.message); }
};

PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then((v) => {
  document.getElementById('uvpaa').textContent = v ? 'да' : 'нет';
});
`;

export function startRpSite(port = 0) {
  let challenge = '';
  let registering = '';
  const users = new Map<string, { id: string; credentials: WebAuthnCredential[] }>();

  const json = (body: unknown, status = 200) => Response.json(body, { status });

  return Bun.serve({
    hostname: 'localhost',
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = url.origin;

      if (url.pathname === '/login' && req.method === 'GET') {
        return html(
          'Демо: вход',
          `<h1>Демо-сайт</h1>
<form method="post" action="/login">
  <label>Логин <input name="username" id="username" autocomplete="username"></label>
  <label>Пароль <input type="password" name="password" id="password" autocomplete="current-password"></label>
  <button type="submit">Войти</button>
</form>`,
        );
      }
      if (url.pathname === '/login' && req.method === 'POST') {
        const form = await req.formData();
        return html(
          'Демо: готово',
          `<h1 id="welcome">Добро пожаловать, ${escapeHtml(String(form.get('username')))}</h1>`,
        );
      }
      if (url.pathname === '/otp') {
        return html(
          'Демо: код 2FA',
          `<h1>Подтверждение входа</h1>
<form method="post" action="/login">
  <label>Код из приложения <input name="code" id="code" autocomplete="one-time-code" inputmode="numeric" maxlength="6"></label>
  <button type="submit">Подтвердить</button>
</form>`,
        );
      }
      if (url.pathname === '/passkeys') {
        return html(
          'Демо: passkeys',
          `<h1>Passkeys</h1>
<p>Платформенный аутентификатор: <span id="uvpaa">…</span></p>
<input id="username" value="alice@example.com" aria-label="Имя для passkey">
<button id="register">Создать passkey</button>
<button id="login">Войти с passkey</button>
<div id="status"></div>
<script>${PASSKEY_SCRIPT}</script>`,
        );
      }

      if (url.pathname === '/webauthn/register/options') {
        const { username } = (await req.json()) as { username: string };
        const user = users.get(username) ?? { id: crypto.randomUUID(), credentials: [] };
        users.set(username, user);
        registering = username;
        const options = await generateRegistrationOptions({
          rpName: 'Демо-сайт',
          rpID: RP_ID,
          userName: username,
          userID: new TextEncoder().encode(user.id),
          attestationType: 'none',
          excludeCredentials: user.credentials.map((c) => ({ id: c.id, transports: c.transports })),
          authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
        });
        challenge = options.challenge;
        return json(options);
      }
      if (url.pathname === '/webauthn/register/verify') {
        const body = await req.json();
        try {
          const result = await verifyRegistrationResponse({
            response: body,
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRPID: RP_ID,
          });
          if (!result.verified) return json({ verified: false, error: 'not verified' });
          const username = registering;
          const user = users.get(username);
          if (!user) return json({ verified: false, error: 'no user' });
          user.credentials.push({
            ...result.registrationInfo.credential,
            transports: body.response.transports as AuthenticatorTransport[],
          });
          return json({ verified: true, username });
        } catch (e) {
          return json({ verified: false, error: String(e) });
        }
      }
      if (url.pathname === '/webauthn/login/options') {
        // Sign-in requires verification: an unlocked Arx answers without asking the master password again.
        const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required' });
        challenge = options.challenge;
        return json(options);
      }
      if (url.pathname === '/webauthn/login/verify') {
        const body = await req.json();
        for (const [username, user] of users) {
          const credential = user.credentials.find((c) => c.id === body.id);
          if (!credential) continue;
          try {
            const result = await verifyAuthenticationResponse({
              response: body,
              expectedChallenge: challenge,
              expectedOrigin: origin,
              expectedRPID: RP_ID,
              credential,
              requireUserVerification: true,
            });
            const handle = body.response.userHandle
              ? new TextDecoder().decode(
                  Uint8Array.from(atob(body.response.userHandle.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
                    c.charCodeAt(0),
                  ),
                )
              : null;
            if (handle !== null && handle !== user.id)
              return json({ verified: false, error: 'userHandle mismatch' });
            return json({ verified: result.verified, username });
          } catch (e) {
            return json({ verified: false, error: String(e) });
          }
        }
        return json({ verified: false, error: 'unknown credential' });
      }
      return new Response('not found', { status: 404 });
    },
  });
}

if (import.meta.main) {
  const server = startRpSite(Number(process.argv[2] ?? 4092));
  console.log(
    `demo site: http://localhost:${server.port}/login  ·  http://localhost:${server.port}/passkeys`,
  );
}
