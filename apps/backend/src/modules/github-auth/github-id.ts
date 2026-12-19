const POSTGRES_BIGINT_MAX = 9_223_372_036_854_775_807n;

export function parseGitHubId(value: unknown): string | undefined {
  let decimal: string;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return undefined;
    decimal = String(value);
  } else if (typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value)) {
    decimal = value;
  } else {
    return undefined;
  }
  try {
    const parsed = BigInt(decimal);
    return parsed > 0n && parsed <= POSTGRES_BIGINT_MAX ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function githubIdBigInt(decimal: string): bigint {
  const validated = parseGitHubId(decimal);
  if (!validated || validated !== decimal) throw new TypeError('Invalid GitHub numeric ID');
  return BigInt(validated);
}
