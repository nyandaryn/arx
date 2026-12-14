/**
 * Login-field detection, including open and closed shadow roots (content scripts may enter both through
 * `chrome.dom.openOrClosedShadowRoot`).
 */

type Root = Document | ShadowRoot;

function shadowOf(el: Element): ShadowRoot | null {
  try {
    return chrome.dom?.openOrClosedShadowRoot?.(el as HTMLElement) ?? el.shadowRoot;
  } catch {
    return el.shadowRoot;
  }
}

/** All inputs under `root`, in document order, descending into shadow roots. */
export function deepInputs(root: Root | Element = document): HTMLInputElement[] {
  const out: HTMLInputElement[] = [];
  const visit = (node: Root | Element) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode as Element | null; el; el = walker.nextNode() as Element | null) {
      if (el instanceof HTMLInputElement) out.push(el);
      const shadow = el.nodeType === Node.ELEMENT_NODE ? shadowOf(el) : null;
      if (shadow) visit(shadow);
    }
  };
  visit(root);
  return out;
}

/** The focused element, looking through shadow roots. */
export function deepActiveElement(): Element | null {
  let el: Element | null = document.activeElement;
  while (el) {
    const inner = shadowOf(el)?.activeElement ?? null;
    if (!inner) break;
    el = inner;
  }
  return el;
}

export function isVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  const style = getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0;
}

function editable(input: HTMLInputElement): boolean {
  return !input.disabled && !input.readOnly;
}

function hints(input: HTMLInputElement): string {
  return [
    input.name,
    input.id,
    input.placeholder,
    input.getAttribute('aria-label'),
    input.getAttribute('autocomplete'),
    input.className,
    input.labels?.[0]?.textContent,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

const TEXT_TYPES = new Set(['text', 'email', 'tel', '', 'number']);
const USERNAME_HINT = /user|login|e-?mail|phone|account|ident|логин|почт|телефон|имя пользователя|аккаунт/;
const NOT_USERNAME_HINT = /search|query|captcha|coupon|promo|поиск|otp|one-time|2fa|mfa|totp|token|code|код/;
const TOTP_HINT =
  /one-time-code|otp|totp|2fa|mfa|two.?factor|verification.?code|auth.?code|security.?code|passcode|код подтверждения|одноразов|код из приложения/;

export const isPasswordField = (input: HTMLInputElement) => input.type === 'password' && editable(input);

export function isTotpField(input: HTMLInputElement): boolean {
  if (!editable(input) || !TEXT_TYPES.has(input.type) || input.type === 'email') return false;
  if ((input.autocomplete ?? '').includes('one-time-code')) return true;
  const h = hints(input);
  if (!TOTP_HINT.test(h)) return false;
  const max = input.maxLength;
  return max <= 0 || (max >= 6 && max <= 10);
}

/** 0 = not a username field, 1 = plausible, 2 = declared (autocomplete) or strongly hinted. */
export function usernameScore(input: HTMLInputElement): 0 | 1 | 2 {
  if (!editable(input) || !TEXT_TYPES.has(input.type) || input.type === 'number') return 0;
  const auto = (input.autocomplete ?? '').toLowerCase();
  if (/\b(username|email)\b/.test(auto)) return 2;
  if (isTotpField(input)) return 0;
  const h = hints(input);
  if (NOT_USERNAME_HINT.test(h)) return 0;
  if (input.type === 'email' || USERNAME_HINT.test(h)) return 2;
  return 1;
}

/** Inputs in the same form as `field`, or in its document / shadow root when it has no form. */
export function scopeInputs(field: HTMLInputElement): HTMLInputElement[] {
  if (field.form)
    return [...field.form.elements].filter((e): e is HTMLInputElement => e instanceof HTMLInputElement);
  const root = field.getRootNode();
  return deepInputs(root instanceof ShadowRoot ? root : document);
}

/** The username input that belongs to a password input: declared one first, else the closest before it. */
export function usernameFor(password: HTMLInputElement): HTMLInputElement | null {
  const inputs = scopeInputs(password).filter((i) => i !== password && isVisible(i));
  const declared = inputs.find((i) => /\b(username|email)\b/.test((i.autocomplete ?? '').toLowerCase()));
  if (declared && editable(declared)) return declared;
  const all = scopeInputs(password);
  const index = all.indexOf(password);
  const before = (index >= 0 ? all.slice(0, index) : all).filter((i) => isVisible(i) && usernameScore(i) > 0);
  return before.at(-1) ?? null;
}

/** The password a submitted form carries: the new one on sign-up / change forms. */
export function submittedPassword(fields: HTMLInputElement[]): HTMLInputElement | null {
  const filled = fields.filter((f) => f.value);
  if (filled.length === 0) return null;
  const declaredNew = filled.find((f) => (f.autocomplete ?? '').includes('new-password'));
  if (declaredNew) return declaredNew;
  const last = filled.at(-1);
  const prev = filled.at(-2);
  if (last && prev && last.value === prev.value) return last;
  return filled[0] ?? null;
}

/** Native setter + events, so frameworks (React, Vue, Angular) see the change. */
export function setInputValue(input: HTMLInputElement, value: string): void {
  input.focus({ preventScroll: true });
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      composed: true,
      inputType: 'insertReplacementText',
      data: value,
    }),
  );
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

/** Fields that get the inline menu: the 2FA code field too, since a login fills its current code. */
export function isLoginField(input: HTMLInputElement): 'password' | 'username' | 'totp' | null {
  if (!isVisible(input)) return null;
  if (isPasswordField(input)) return 'password';
  if (isTotpField(input)) return 'totp';
  if (usernameScore(input) === 0) return null;
  const scope = scopeInputs(input);
  const password = scope.find((i) => isPasswordField(i) && isVisible(i));
  if (password) return usernameFor(password) === input ? 'username' : null;
  // A username-only step of a two-step login.
  const single =
    usernameScore(input) === 2 && scope.filter((i) => isVisible(i) && usernameScore(i) > 0).length === 1;
  return single ? 'username' : null;
}
