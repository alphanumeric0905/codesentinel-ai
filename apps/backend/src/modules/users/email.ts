import { z } from 'zod';

// Only U+0020 may surround an address and be trimmed. Other Unicode whitespace
// and ASCII whitespace controls are rejected so PostgreSQL can enforce the same policy.
const unsupportedWhitespaceCodePoints = new Set([
  0x0085, 0x00a0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);
const asciiEmailPattern = /^[A-Za-z0-9_'+-]+(?:\.[A-Za-z0-9_'+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

function containsUnsupportedWhitespace(email: string): boolean {
  for (const character of email) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (
      (codePoint >= 0x0009 && codePoint <= 0x000d)
      || (codePoint >= 0x2000 && codePoint <= 0x200a)
      || unsupportedWhitespaceCodePoints.has(codePoint)
    )) return true;
  }
  return false;
}

function containsNonAscii(email: string): boolean {
  for (const character of email) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && codePoint > 0x7f) return true;
  }
  return false;
}

export const normalizedEmailSchema = z.string()
  .refine((email) => !containsUnsupportedWhitespace(email), 'Email contains unsupported whitespace')
  .transform((email) => email.replace(/^ +| +$/g, ''))
  .refine((email) => !containsNonAscii(email), 'Email must contain ASCII characters only')
  .transform((email) => email.toLowerCase())
  .pipe(z.string()
    .max(254, 'Email must be at most 254 ASCII characters')
    .regex(asciiEmailPattern, 'Email must use the supported ASCII address syntax')
    .refine((email) => email.slice(0, email.indexOf('@')).length <= 64, 'Email local part must be at most 64 characters'));

export function normalizeEmail(email: string): string {
  return normalizedEmailSchema.parse(email);
}
