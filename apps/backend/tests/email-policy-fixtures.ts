export const emailBoundaryCases = {
  maxLocalPart: `${'a'.repeat(64)}@example.com`,
  maxAddressLength: `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`,
  maxDomainLabel: `a@${'b'.repeat(63)}.com`,
} as const;

export const supportedAsciiEmails = [
  'alice@example.com',
  'dev.user+review@example.co.uk',
  "O'Hara_1-test@example-domain.com",
] as const;

export const invalidAsciiEmails = [
  ['missing local part', '@example.com'],
  ['missing domain', 'user@'],
  ['missing domain suffix', 'user@example.c'],
  ['non-ASCII local part', 'usér@example.com'],
  ['non-ASCII domain', 'user@exämple.com'],
  ['Kelvin sign lowercases to an ASCII letter', 'Kelvin@example.com'],
  ['empty local atom', 'first..last@example.com'],
  ['invalid domain label', 'user@example-.com'],
  ['domain label begins with a hyphen', 'user@-invalid.example.com'],
  ['local part over 64 characters', `${'a'.repeat(65)}@example.com`],
  ['address over 254 characters', `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}.com`],
] as const;

export const disallowedEmailWhitespace = [
  '\t', '\n', '\r', '\u000b', '\u000c', '\u0085', '\u00a0', '\u1680',
  '\u2003', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff',
] as const;
