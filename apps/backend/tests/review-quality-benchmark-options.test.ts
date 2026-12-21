import { describe, expect, it } from 'vitest';
import { parseReviewQualityBenchmarkOptions } from '../scripts/review-quality-benchmark-options';

describe('review-quality benchmark options', () => {
  it('requires an explicit provider and defaults to one repetition', () => {
    expect(() => parseReviewQualityBenchmarkOptions([])).toThrow('Select a provider explicitly');
    expect(parseReviewQualityBenchmarkOptions(['--provider=ollama'])).toEqual({ provider: 'ollama', repetitions: 1 });
  });

  it('selects Groq directly with configurable repetitions', () => {
    expect(parseReviewQualityBenchmarkOptions(['--provider', 'groq', '--repetitions', '3']))
      .toEqual({ provider: 'groq', repetitions: 3 });
  });

  it.each(['0', '21', '2.5', 'abc'])('rejects invalid repetition count %s', (value) => {
    expect(() => parseReviewQualityBenchmarkOptions(['--provider=ollama', `--repetitions=${value}`])).toThrow();
  });

  it('rejects provider ambiguity and unknown options', () => {
    expect(() => parseReviewQualityBenchmarkOptions(['--provider=ollama', '--provider=groq'])).toThrow();
    expect(() => parseReviewQualityBenchmarkOptions(['--provider=ollama', '--fallback=groq'])).toThrow();
  });
});
