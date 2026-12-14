import { describe, expect, test } from 'bun:test';
import { generatePassword, passwordStrength, randomInt } from '../src/index.ts';

describe('generator', () => {
  test('length and classes', () => {
    for (let i = 0; i < 200; i++) {
      const pw = generatePassword({
        length: 12,
        lowercase: true,
        uppercase: true,
        digits: true,
        symbols: true,
        avoidAmbiguous: false,
      });
      expect(pw).toHaveLength(12);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[^a-zA-Z0-9]/);
    }
  });

  test('digits only, ambiguous characters excluded', () => {
    for (let i = 0; i < 100; i++) {
      const pw = generatePassword({
        length: 30,
        lowercase: false,
        uppercase: false,
        digits: true,
        symbols: false,
        avoidAmbiguous: true,
      });
      expect(pw).toMatch(/^[2-9]{30}$/);
    }
  });

  test('length is clamped', () => {
    const pw = generatePassword({
      length: 1000,
      lowercase: true,
      uppercase: false,
      digits: false,
      symbols: false,
      avoidAmbiguous: false,
    });
    expect(pw).toHaveLength(128);
  });

  test('randomInt stays in range and covers it', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 2000; i++) {
      const v = randomInt(7);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(7);
      seen.add(v);
    }
    expect(seen.size).toBe(7);
  });

  test('strength', () => {
    expect(passwordStrength('')).toBe(0);
    expect(passwordStrength('aaaaaaaa')).toBe(0);
    expect(passwordStrength('Tr0ub4dor&3')).toBeGreaterThanOrEqual(2);
    expect(passwordStrength(generatePassword())).toBe(4);
  });
});
