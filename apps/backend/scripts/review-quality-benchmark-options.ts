export type BenchmarkProvider = 'ollama' | 'groq';

export interface ReviewQualityBenchmarkOptions {
  provider: BenchmarkProvider;
  repetitions: number;
}

export function parseReviewQualityBenchmarkOptions(args: string[]): ReviewQualityBenchmarkOptions {
  let provider: BenchmarkProvider | undefined;
  let repetitions = 1;
  for (let index = 0; index < args.length; index += 1) {
    const [key, inlineValue] = args[index]?.split('=', 2) ?? [];
    const value = inlineValue ?? (key === '--provider' || key === '--repetitions' ? args[++index] : undefined);
    if (key === '--provider' && (value === 'ollama' || value === 'groq')) {
      if (provider !== undefined) throw new Error('Provider may be selected only once');
      provider = value;
      continue;
    }
    if (key === '--repetitions' && value !== undefined && /^\d+$/.test(value)) {
      const parsed = Number(value);
      if (parsed < 1 || parsed > 20) throw new Error('Repetitions must be between 1 and 20');
      repetitions = parsed;
      continue;
    }
    throw new Error('Use --provider=ollama|groq and optional --repetitions=1..20');
  }
  if (!provider) throw new Error('Select a provider explicitly with --provider=ollama or --provider=groq');
  return { provider, repetitions };
}
