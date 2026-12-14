/** Password generation and a rough strength estimate for the UI meter. */

export interface PasswordOptions {
  length: number;
  lowercase: boolean;
  uppercase: boolean;
  digits: boolean;
  symbols: boolean;
  /** Drops characters that are easy to confuse when read: `Il1O0o` and similar. */
  avoidAmbiguous: boolean;
}

export const DEFAULT_PASSWORD_OPTIONS: PasswordOptions = {
  length: 20,
  lowercase: true,
  uppercase: true,
  digits: true,
  symbols: true,
  avoidAmbiguous: false,
};

export const PASSWORD_LENGTH = { min: 4, max: 128 } as const;

const SETS = {
  lowercase: 'abcdefghijklmnopqrstuvwxyz',
  uppercase: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  symbols: '!@#$%^&*-_=+?.:;,~',
} as const;
const AMBIGUOUS = new Set('Il1O0o|;:,.~');

/** Uniform integer in `[0, max)` from the CSPRNG (rejection sampling, no modulo bias). */
export function randomInt(max: number): number {
  if (!Number.isInteger(max) || max <= 0 || max > 0x100000000) throw new Error('invalid range');
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const v = buf[0] as number;
    if (v < limit) return v % max;
  }
}

function pick(chars: string): string {
  return chars[randomInt(chars.length)] as string;
}

export function generatePassword(options: PasswordOptions = DEFAULT_PASSWORD_OPTIONS): string {
  const length = Math.min(PASSWORD_LENGTH.max, Math.max(PASSWORD_LENGTH.min, Math.floor(options.length)));
  const classes = (Object.keys(SETS) as (keyof typeof SETS)[])
    .filter((name) => options[name])
    .map((name) =>
      options.avoidAmbiguous
        ? [...SETS[name]].filter((c) => !AMBIGUOUS.has(c)).join('')
        : (SETS[name] as string),
    );
  if (classes.length === 0) classes.push(SETS.lowercase);

  // One character from every selected class, the rest from all of them, then a Fisher–Yates shuffle.
  const all = classes.join('');
  const chars = classes.slice(0, length).map(pick);
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join('');
}

export type Strength = 0 | 1 | 2 | 3 | 4;

/** Entropy as if the password were random over the character classes it uses. Optimistic for human choices. */
export function estimateEntropy(password: string): number {
  if (!password) return 0;
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[0-9]/.test(password)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(password)) pool += 33;
  const unique = new Set(password).size;
  // Repeated characters add little: weight the length by how varied the password is.
  const effectiveLength = Math.min(password.length, unique * 2);
  return Math.round(effectiveLength * Math.log2(Math.max(pool, 2)));
}

export function passwordStrength(password: string): Strength {
  const bits = estimateEntropy(password);
  if (bits < 28) return 0;
  if (bits < 45) return 1;
  if (bits < 60) return 2;
  if (bits < 80) return 3;
  return 4;
}
