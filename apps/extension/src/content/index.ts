/**
 * Content script (every frame, isolated world).
 *
 * - Fills logins the worker sends (only to frames whose URL matches the login; see background/autofill).
 * - Reports submitted logins so the worker can offer to save them.
 * - Shows the save bar (top frame) and the inline menu button in login fields.
 * - Relays WebAuthn calls between the MAIN-world shim (top frame) and the worker.
 *
 * Everything the page can influence here is treated as untrusted input; the worker never takes the
 * page's word for its origin.
 */
import {
  type ContentMessage,
  PAGE_CHANNEL,
  type PageRequest,
  type PageResponse,
  type PageState,
  type TabMessage,
  type TypedLogin,
} from '../shared/messages.ts';
import {
  deepActiveElement,
  deepInputs,
  isLoginField,
  isPasswordField,
  isTotpField,
  isVisible,
  scopeInputs,
  setInputValue,
  submittedPassword,
  usernameFor,
  usernameScore,
} from './fields.ts';
import {
  closeMenu,
  hideInline,
  hideSaveBar,
  inlineAnchor,
  isOverlayElement,
  onMenuOpen,
  resizeSaveBar,
  showInlineIcon,
  showSaveBar,
} from './overlay.ts';

const isTop = window === window.top;

function send<T>(message: ContentMessage): Promise<T | null> {
  try {
    return chrome.runtime.sendMessage(message).then(
      (r) => (r ?? null) as T | null,
      () => null,
    );
  } catch {
    // Extension reloaded or removed: this script is orphaned.
    return Promise.resolve(null);
  }
}

// ------------------------------------------------------------------------------------------------ fill

function fillPage(fill: { username: string; password: string; totp: string | null }): {
  filled: boolean;
  totpFilled: boolean;
} {
  const inputs = deepInputs().filter(isVisible);
  let filled = false;
  const passwords = inputs.filter(isPasswordField);
  if (passwords.length > 0) {
    const primary =
      passwords.find((p) => (p.autocomplete ?? '').includes('current-password')) ?? passwords[0];
    if (primary) {
      const user = usernameFor(primary);
      if (user && fill.username) setInputValue(user, fill.username);
      setInputValue(primary, fill.password);
      filled = true;
    }
  } else if (fill.username) {
    const user = inputs.find((i) => usernameScore(i) === 2) ?? null;
    if (user) {
      setInputValue(user, fill.username);
      filled = true;
    }
  }

  let totpFilled = false;
  if (fill.totp) {
    const totpFields = inputs.filter(isTotpField);
    const digits = inputs.filter((i) => i.maxLength === 1 && /^(text|tel|number|)$/.test(i.type));
    if (totpFields.length === 1 && totpFields[0]) {
      setInputValue(totpFields[0], fill.totp);
      totpFilled = true;
    } else if (passwords.length === 0 && digits.length === fill.totp.length) {
      // One box per digit.
      digits.forEach((box, i) => {
        setInputValue(box, fill.totp?.[i] ?? '');
      });
      totpFilled = true;
    }
  }
  return { filled: filled || totpFilled, totpFilled };
}

function insertPassword(password: string): void {
  const active = deepActiveElement();
  const target =
    active instanceof HTMLInputElement && !active.disabled && !active.readOnly
      ? active
      : deepInputs().find((i) => isPasswordField(i) && isVisible(i) && !i.value);
  if (!target) return;
  setInputValue(target, password);
  if (isPasswordField(target)) {
    // "Repeat password" fields of the same form.
    for (const other of scopeInputs(target)) {
      if (other !== target && isPasswordField(other) && isVisible(other) && !other.value)
        setInputValue(other, password);
    }
  }
}

// ------------------------------------------------------------------------------------- submit capture

let lastReport = '';
let lastReportAt = 0;

function report(username: string, password: string): void {
  const key = `${username}\u0000${password}`;
  if (key === lastReport && Date.now() - lastReportAt < 3000) return;
  lastReport = key;
  lastReportAt = Date.now();
  void send({ type: 'cs:submitted', username, password });
}

/** Collects what a login/sign-up form around `origin` is about to submit. */
function capture(origin: Element | null): void {
  const field =
    origin instanceof HTMLInputElement
      ? origin
      : origin instanceof HTMLFormElement
        ? ([...origin.elements].find((e) => e instanceof HTMLInputElement) as HTMLInputElement | undefined)
        : undefined;
  const scope = field ? scopeInputs(field) : deepInputs();
  const passwords = scope.filter((i) => i.type === 'password' && isVisible(i));
  const password = submittedPassword(passwords);
  if (password) {
    report(usernameFor(password)?.value.trim() ?? '', password.value);
    return;
  }
  // First step of a two-step login: remember the username for the password step.
  const users = scope.filter((i) => isVisible(i) && usernameScore(i) === 2 && i.value.trim());
  if (users.length === 1 && users[0]) void send({ type: 'cs:username', username: users[0].value.trim() });
}

const SUBMIT_TEXT =
  /log\s?in|sign\s?in|sign\s?up|register|continue|next|submit|войти|вход|далее|продолжить|зарегистр|создать|сохранить|save/i;

function looksLikeSubmit(el: Element): boolean {
  if (el instanceof HTMLInputElement) return el.type === 'submit' || el.type === 'image';
  if (el instanceof HTMLButtonElement) {
    if (el.type === 'submit' && el.form) return true;
    if (el.type === 'reset') return false;
  }
  const text = `${el.textContent ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('value') ?? ''}`;
  return SUBMIT_TEXT.test(text.slice(0, 200));
}

document.addEventListener(
  'submit',
  (e) => {
    if (e.target instanceof HTMLFormElement) capture(e.target);
  },
  true,
);

document.addEventListener(
  'click',
  (e) => {
    const target = e.composedPath()[0];
    if (!(target instanceof Element)) return;
    const button = target.closest('button, input[type=submit], input[type=image], [role=button], a');
    if (!button || !looksLikeSubmit(button)) return;
    const form = (button as HTMLButtonElement).form ?? button.closest('form');
    capture(form ?? null);
  },
  true,
);

document.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const target = e.composedPath()[0];
    if (target instanceof HTMLInputElement && (isPasswordField(target) || usernameScore(target) > 0))
      capture(target);
  },
  true,
);

/** A login typed into a visible form of this frame (the vault was locked, so nothing was offered yet). */
function typedLogin(): TypedLogin | null {
  const passwords = deepInputs().filter((i) => i.type === 'password' && isVisible(i));
  const password = submittedPassword(passwords);
  if (!password) return null;
  return { username: usernameFor(password)?.value.trim() ?? '', password: password.value };
}

// ----------------------------------------------------------------------------------------- page state

onMenuOpen((nonce) => send({ type: 'cs:inline-open', nonce }));

let state: PageState | null = null;
let stateAt = 0;

async function refreshState(force = false): Promise<PageState | null> {
  if (!force && state && Date.now() - stateAt < 2000) return state;
  const next = await send<PageState>({ type: 'cs:page-ready' });
  if (next) {
    state = next;
    stateAt = Date.now();
  }
  return next;
}

function applyState(s: PageState): void {
  state = s;
  stateAt = Date.now();
  if (isTop) {
    if (s.saveBar) showSaveBar();
  }
}

document.addEventListener(
  'focusin',
  (e) => {
    const target = e.composedPath()[0] ?? null;
    // Focus moving into the inline menu itself.
    if (isOverlayElement(target) || target === inlineAnchor()) return;
    if (!(target instanceof HTMLInputElement)) {
      hideInline();
      return;
    }
    const kind = isLoginField(target);
    if (!kind) {
      hideInline();
      return;
    }
    void refreshState().then((s) => {
      if (!s?.inlineMenu || deepActiveElement() !== target) return;
      if (s.matches > 0 || s.locked) showInlineIcon(target, s.locked ? 1 : s.matches);
      else hideInline();
    });
  },
  true,
);

// ---------------------------------------------------------------------------------- worker → content

chrome.runtime.onMessage.addListener((message: TabMessage, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  switch (message?.type) {
    case 'tab:fill':
      sendResponse(fillPage(message.fill));
      hideInline();
      return;
    case 'tab:save-bar':
      if (message.show) showSaveBar();
      else hideSaveBar();
      sendResponse(true);
      return;
    case 'tab:save-bar-height':
      resizeSaveBar(message.height);
      sendResponse(true);
      return;
    case 'tab:inline-close':
      closeMenu();
      inlineAnchor()?.focus({ preventScroll: true });
      sendResponse(true);
      return;
    case 'tab:state':
      applyState(message.state);
      sendResponse(true);
      return;
    case 'tab:insert-password':
      insertPassword(message.password);
      sendResponse(true);
      return;
    case 'tab:collect-login':
      sendResponse(typedLogin());
      return;
    default:
      return;
  }
});

// ------------------------------------------------------------------------------------- WebAuthn relay

function reply(id: string, result: PageResponse['result']): void {
  const message: PageResponse = { channel: PAGE_CHANNEL, dir: 'to-page', id, result };
  window.postMessage(message, '/');
}

function isOutcome(r: unknown): r is { kind: 'ok' | 'fallback' | 'error' } {
  const kind = (r as { kind?: unknown } | null)?.kind;
  return kind === 'ok' || kind === 'fallback' || kind === 'error';
}

if (isTop) {
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const data = e.data as PageRequest | null;
    if (!data || data.channel !== PAGE_CHANNEL || data.dir !== 'to-cs' || typeof data.id !== 'string') return;
    const id = data.id;
    switch (data.kind) {
      case 'available':
        void send<boolean>({ type: 'cs:webauthn-available' }).then((available) =>
          reply(id, { kind: 'available', available: available === true }),
        );
        return;
      case 'create':
        void send({ type: 'cs:webauthn-create', requestId: id, options: data.options }).then((r) =>
          reply(id, isOutcome(r) ? (r as PageResponse['result']) : { kind: 'fallback' }),
        );
        return;
      case 'get':
        void send({ type: 'cs:webauthn-get', requestId: id, options: data.options }).then((r) =>
          reply(id, isOutcome(r) ? (r as PageResponse['result']) : { kind: 'fallback' }),
        );
        return;
      case 'abort':
        void send({ type: 'cs:webauthn-abort', requestId: id });
        return;
    }
  });
}

// ------------------------------------------------------------------------------------------- start-up

if (isTop) {
  const ready = () => void refreshState(true).then((s) => s && applyState(s));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
}
