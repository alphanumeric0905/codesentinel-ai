import { describe, expect, it } from 'vitest';
import { formatConfidence } from '../src/confidence';

describe('formatConfidence', () => {
  it.each([
    ['high', 'Confidence: High'],
    ['medium', 'Confidence: Medium'],
    [0.89, 'Confidence: 89%'],
    [0, 'Confidence: 0%'],
    [1, 'Confidence: 100%'],
  ])('formats valid confidence %s', (value, expected) => {
    expect(formatConfidence(value)).toBe(expected);
  });

  it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01, 1.01, 'unknown'])('marks unavailable confidence %s', (value) => {
    expect(formatConfidence(value)).toBe('Confidence unavailable');
  });
});
