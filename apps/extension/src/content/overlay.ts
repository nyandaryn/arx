/**
 * Extension UI placed over the page: the save bar (top frame) and the inline menu under login fields.
 * Both are extension pages in iframes inside a closed shadow root, so the page can neither style nor read
 * them; the page only sees an opaque host element.
 */

const HOST_STYLE =
  'all: initial !important; position: fixed !important; z-index: 2147483647 !important; display: block !important;';

function makeFrame(path: string, extraStyle: string): { host: HTMLElement; frame: HTMLIFrameElement } {
  const host = document.createElement('arx-overlay');
  host.setAttribute('style', HOST_STYLE + extraStyle);
  const shadow = host.attachShadow({ mode: 'closed' });
  const frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL(path);
  frame.setAttribute('allowtransparency', 'true');
  frame.setAttribute(
    'style',
    'all: initial; display: block; width: 100%; height: 100%; border: 0; color-scheme: normal; background: transparent;',
  );
  shadow.append(frame);
  return { host, frame };
}

function whenBody(fn: () => void): void {
  if (document.documentElement) fn();
  else document.addEventListener('DOMContentLoaded', fn, { once: true });
}

// --------------------------------------------------------------------------------------------- save bar

let saveBar: HTMLElement | null = null;

export function showSaveBar(): void {
  if (window !== window.top || saveBar) return;
  whenBody(() => {
    if (saveBar) return;
    saveBar = makeFrame(
      'notification.html',
      'top: 12px !important; right: 12px !important; width: 404px !important; height: 128px !important;' +
        'border-radius: 14px !important; box-shadow: 0 12px 40px rgba(0,0,0,.28) !important; overflow: hidden !important;',
    ).host;
    document.documentElement.append(saveBar);
  });
}

export function hideSaveBar(): void {
  saveBar?.remove();
  saveBar = null;
}

/** Fits the frame to the height the bar reports, within sane bounds: any site can frame the bar page. */
export function resizeSaveBar(height: number): void {
  if (!saveBar || !Number.isFinite(height)) return;
  const fitted = Math.min(Math.max(Math.ceil(height), 64), 360);
  saveBar.style.setProperty('height', `${fitted}px`, 'important');
}

// ------------------------------------------------------------------------------------------ inline menu

const ICON_SIZE = 22;

let register: (nonce: string) => Promise<unknown> = async () => undefined;
let iconHost: HTMLElement | null = null;
let iconButton: HTMLButtonElement | null = null;
let menuHost: HTMLElement | null = null;
let anchor: HTMLInputElement | null = null;
let menuRows = 1;
let positionFrame = 0;

const ICON_SVG =
  '<svg viewBox="0 0 32 32" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 25V12l3-2v-3h3v2h4V7h3v3l3 2v13h-6v-5a2 2 0 0 0-4 0v5z"/></svg>';

function ensureIcon(onClick: () => void): HTMLElement {
  if (iconHost) return iconHost;
  const host = document.createElement('arx-overlay');
  host.setAttribute(
    'style',
    `${HOST_STYLE}width: ${ICON_SIZE}px !important; height: ${ICON_SIZE}px !important;`,
  );
  const shadow = host.attachShadow({ mode: 'closed' });
  const button = document.createElement('button');
  button.type = 'button';
  button.title = 'Arx: выбрать логин';
  button.setAttribute('aria-label', 'Arx: выбрать логин');
  button.innerHTML = ICON_SVG;
  button.setAttribute(
    'style',
    'all: initial; box-sizing: border-box; display: grid; place-items: center; width: 100%; height: 100%;' +
      'border-radius: 6px; background: #3355d6; color: #fff; cursor: pointer;',
  );
  // Keep focus in the field: the menu needs to know which field it is for.
  button.addEventListener('mousedown', (e) => e.preventDefault());
  button.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  shadow.append(button);
  iconHost = host;
  iconButton = button;
  return host;
}

function place(): void {
  positionFrame = 0;
  if (!anchor?.isConnected) {
    hideInline();
    return;
  }
  const r = anchor.getBoundingClientRect();
  if (r.width === 0 || r.bottom < 0 || r.top > window.innerHeight) {
    if (iconHost) iconHost.style.setProperty('visibility', 'hidden', 'important');
  } else if (iconHost) {
    iconHost.style.setProperty('visibility', 'visible', 'important');
    iconHost.style.setProperty('left', `${Math.round(r.right - ICON_SIZE - 6)}px`, 'important');
    iconHost.style.setProperty('top', `${Math.round(r.top + (r.height - ICON_SIZE) / 2)}px`, 'important');
  }
  if (menuHost) {
    const width = Math.max(Math.min(r.width, 360), 280);
    const height = 42 + Math.min(menuRows, 4) * 52;
    const below = r.bottom + 4 + height <= window.innerHeight || r.top - 4 - height < 0;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
    menuHost.style.setProperty('left', `${Math.round(left)}px`, 'important');
    menuHost.style.setProperty(
      'top',
      `${Math.round(below ? r.bottom + 4 : r.top - 4 - height)}px`,
      'important',
    );
    menuHost.style.setProperty('width', `${Math.round(width)}px`, 'important');
    menuHost.style.setProperty('height', `${height}px`, 'important');
  }
}

function schedulePlace(): void {
  if (!positionFrame) positionFrame = requestAnimationFrame(place);
}

function onOutsidePointer(e: Event): void {
  const path = e.composedPath();
  if (iconHost && path.includes(iconHost)) return;
  if (menuHost && path.includes(menuHost)) return;
  if (anchor && path.includes(anchor)) return;
  hideInline();
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && menuHost) {
    closeMenu();
    e.stopPropagation();
  }
}

let listening = false;
function listen(on: boolean): void {
  if (on === listening) return;
  listening = on;
  const method = on ? 'addEventListener' : 'removeEventListener';
  window[method]('scroll', schedulePlace, { capture: true, passive: true } as AddEventListenerOptions);
  window[method]('resize', schedulePlace, { passive: true } as AddEventListenerOptions);
  document[method]('pointerdown', onOutsidePointer as EventListener, true);
  document[method]('keydown', onKey as EventListener, true);
}

/** Shows the Arx button in `field`; `rows` sizes the menu it opens. */
export function showInlineIcon(field: HTMLInputElement, rows: number): void {
  if (anchor !== field) closeMenu();
  anchor = field;
  menuRows = Math.max(1, rows);
  const host = ensureIcon(toggleMenu);
  if (!host.isConnected) document.documentElement.append(host);
  listen(true);
  place();
}

function toggleMenu(): void {
  if (menuHost) closeMenu();
  else void openMenu();
}

/** Called before every menu opens: tells the worker the nonce the new menu will present. */
export function onMenuOpen(fn: (nonce: string) => Promise<unknown>): void {
  register = fn;
}

let opening = false;
export async function openMenu(): Promise<void> {
  if (!anchor || menuHost || opening) return;
  opening = true;
  try {
    const nonce = crypto.randomUUID();
    await register(nonce);
    if (!anchor || menuHost) return;
    menuHost = makeFrame(
      `inline-menu.html#${nonce}`,
      'border-radius: 12px !important; box-shadow: 0 10px 30px rgba(0,0,0,.25) !important; overflow: hidden !important;',
    ).host;
    document.documentElement.append(menuHost);
    iconButton?.setAttribute('aria-expanded', 'true');
    place();
  } finally {
    opening = false;
  }
}

export function closeMenu(): void {
  menuHost?.remove();
  menuHost = null;
  iconButton?.setAttribute('aria-expanded', 'false');
}

export function hideInline(): void {
  closeMenu();
  iconHost?.remove();
  anchor = null;
  listen(false);
}

export function inlineAnchor(): HTMLInputElement | null {
  return anchor;
}

export function isOverlayElement(el: EventTarget | null): boolean {
  return !!el && (el === iconHost || el === menuHost || el === saveBar);
}
