import { performance } from 'node:perf_hooks';
import { env } from '../src/config/env';
import { GroqReviewProvider } from '../src/modules/reviews/groq.provider';
import { OllamaReviewProvider } from '../src/modules/reviews/ollama.provider';
import { ReviewProviderError, type ReviewProvider } from '../src/modules/reviews/review-contract';
import { averageReviewQualityCases, prepareAverageReviewDiff } from '../tests/fixtures/review-quality-benchmark';
import { evaluateReviewQualityContent } from '../tests/fixtures/review-quality-evaluation';
import { parseReviewQualityBenchmarkOptions, type BenchmarkProvider } from './review-quality-benchmark-options';

interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

interface CapturedResponse {
  status?: number;
  content?: string;
  usage: TokenUsage;
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function providerFetch(provider: BenchmarkProvider, capture: CapturedResponse): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    capture.status = response.status;
    try {
      const payload = await response.clone().json() as Record<string, unknown>;
      if (provider === 'ollama') {
        const message = payload.message;
        if (message && typeof message === 'object' && 'content' in message && typeof message.content === 'string') {
          capture.content = message.content;
        }
        capture.usage = {
          inputTokens: tokenCount(payload.prompt_eval_count),
          outputTokens: tokenCount(payload.eval_count),
          totalTokens: null,
        };
      } else {
        const choices = payload.choices;
        const first = Array.isArray(choices) ? choices[0] : undefined;
        const message = first && typeof first === 'object' && 'message' in first ? first.message : undefined;
        if (message && typeof message === 'object' && 'content' in message && typeof message.content === 'string') {
          capture.content = message.content;
        }
        const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage as Record<string, unknown> : {};
        capture.usage = {
          inputTokens: tokenCount(usage.prompt_tokens),
          outputTokens: tokenCount(usage.completion_tokens),
          totalTokens: tokenCount(usage.total_tokens),
        };
      }
    } catch {
      // Keep only allowlisted response fields. The provider handles malformed bodies.
    }
    return response;
  };
}

function createProvider(provider: BenchmarkProvider, fetchImpl: typeof fetch): ReviewProvider {
  if (provider === 'ollama') return new OllamaReviewProvider({ baseUrl: env.OLLAMA_BASE_URL, model: env.OLLAMA_MODEL, fetchImpl });
  if (!env.GROQ_API_KEY) throw new Error('Groq benchmark requires GROQ_API_KEY in apps/backend/.env');
  return new GroqReviewProvider({ apiKey: env.GROQ_API_KEY, model: env.GROQ_MODEL, fetchImpl });
}

function percentileMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const result = sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return Math.round(result);
}

async function main(): Promise<void> {
  const options = parseReviewQualityBenchmarkOptions(process.argv.slice(2));
  const timeoutMs = options.provider === 'ollama' ? env.OLLAMA_TIMEOUT_MS : env.GROQ_TIMEOUT_MS;
  const rows: Array<{ fixture: string; durationMs: number; passed: boolean }> = [];

  for (let repetition = 1; repetition <= options.repetitions; repetition += 1) {
    for (const [caseIndex, testCase] of averageReviewQualityCases.entries()) {
      const capture: CapturedResponse = { usage: { inputTokens: null, outputTokens: null, totalTokens: null } };
      const provider = createProvider(options.provider, providerFetch(options.provider, capture));
      const prepared = prepareAverageReviewDiff(testCase);
      const startedAt = performance.now();
      let providerError: { kind: string; category: string; httpStatus: number | null; errorClass: string } | null = null;
      try {
        await provider.generate({
          title: `Synthetic benchmark: ${testCase.name}`,
          baseBranch: 'main',
          headBranch: 'benchmark',
          files: prepared.files,
        }, { timeoutMs, attempt: (repetition - 1) * averageReviewQualityCases.length + caseIndex + 1, requestId: `synthetic-${repetition}-${caseIndex + 1}` });
      } catch (error: unknown) {
        providerError = error instanceof ReviewProviderError
          ? {
            kind: error.kind,
            category: error.diagnostic?.category ?? error.kind,
            httpStatus: error.diagnostic?.httpStatus ?? capture.status ?? null,
            errorClass: error.diagnostic?.errorClass ?? error.name,
          }
          : { kind: 'unexpected_error', category: 'unexpected_error', httpStatus: capture.status ?? null, errorClass: error instanceof Error ? error.constructor.name : 'UnknownError' };
      }
      const providerResponseMs = Math.round(performance.now() - startedAt);
      const evaluation = evaluateReviewQualityContent(capture.content, testCase, prepared);
      rows.push({ fixture: testCase.name, durationMs: providerResponseMs, passed: evaluation.passed });
      console.log(JSON.stringify({
        repetition,
        fixture: testCase.name,
        result: evaluation.passed ? 'PASS' : 'FAIL',
        expected: testCase.expected === 'clean' ? 'zero findings' : `medium bug on added line ${testCase.expectedLine}`,
        provider: provider.name,
        model: provider.model,
        providerResponseMs,
        fullApplicationReviewMs: null,
        tokenUsage: capture.usage,
        httpStatus: capture.status ?? null,
        providerError,
        schemaValid: evaluation.schemaValid,
        rawFindingCount: evaluation.rawModelFindingCount,
        acceptedFindingCount: evaluation.acceptedFindingCount,
        rejectedFindingCount: evaluation.rejectedFindingCount,
        expectedCategoryMatchCount: evaluation.expectedCategoryMatchCount,
        expectedCategoryMismatchCount: evaluation.expectedCategoryMismatchCount,
        expectedSeverityMatchCount: evaluation.expectedSeverityMatchCount,
        expectedSeverityMismatchCount: evaluation.expectedSeverityMismatchCount,
        sourceAttributionAccuracy: evaluation.sourceAttributionAccuracy,
        rawModelFindings: evaluation.rawModelFindings,
      }));
    }
  }

  for (const testCase of averageReviewQualityCases) {
    const timings = rows.filter((row) => row.fixture === testCase.name).map((row) => row.durationMs);
    const averageMs = timings.length === 0 ? null : Math.round(timings.reduce((sum, value) => sum + value, 0) / timings.length);
    console.log(JSON.stringify({
      type: 'latency_summary', provider: options.provider, fixture: testCase.name, repetitions: timings.length,
      averageProviderResponseMs: averageMs, medianProviderResponseMs: percentileMedian(timings), fullApplicationReviewMs: null,
    }));
  }

  if (rows.some((row) => !row.passed)) process.exitCode = 1;
}

void main().catch(() => {
  console.error('Synthetic provider benchmark could not complete. Check the selected provider configuration and availability.');
  process.exitCode = 1;
});
