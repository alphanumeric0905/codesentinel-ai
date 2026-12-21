import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { buildReviewInput, parseReviewOutput, reviewOutputSchema, systemInstruction, type ReviewGenerationInput, type ReviewGenerator, type ReviewOutput } from './review-contract';
import { inspectGeminiError, measureReviewStage, withGeminiTransientRetries, type SafeProviderDiagnostic } from './review-diagnostics';
export { reviewOutputSchema, systemInstruction } from './review-contract';
export type { ReviewGenerationInput, ReviewGenerator, ReviewOutput } from './review-contract';

export class GeminiUnavailableError extends Error { constructor() { super('AI review is not configured'); } }
export type GeminiFailureKind = 'timeout' | 'rate_limited' | 'unauthorized' | 'provider' | 'invalid_response';
export class GeminiProviderError extends Error {
  constructor(readonly kind: GeminiFailureKind = 'provider', readonly diagnostic?: SafeProviderDiagnostic) { super('AI review provider failed'); this.name = 'GeminiProviderError'; }
}

export const MAX_GENERATION_OUTPUT_TOKENS = 8192;
export const MAX_GEMINI_RESPONSE_BYTES = 128 * 1024;

export function classifyGeminiProviderError(error: unknown): GeminiFailureKind {
  const diagnostic = inspectGeminiError(error);
  if (diagnostic.category === 'timeout') return 'timeout';
  if (diagnostic.category === 'rate_limited') return 'rate_limited';
  if (diagnostic.category === 'unauthorized') return 'unauthorized';
  return 'provider';
}

export class GeminiReviewService implements ReviewGenerator {
  constructor(private readonly apiKey = env.GEMINI_API_KEY, private readonly model = env.GEMINI_MODEL, private readonly timeoutMs = env.GEMINI_REQUEST_TIMEOUT_MS) {}

  async generate(input: ReviewGenerationInput, requestId?: unknown, deadlineMs?: number): Promise<ReviewOutput> {
    if (!this.apiKey) throw new GeminiUnavailableError();
    const requestTimeoutMs = Math.min(this.timeoutMs, deadlineMs === undefined ? this.timeoutMs : Math.max(0, deadlineMs));
    if (requestTimeoutMs <= 0) throw new GeminiProviderError('timeout', { category: 'timeout', sdkErrorClass: 'GeminiRequestDeadlineError' });
    try {
      const ai = new GoogleGenAI({ apiKey: this.apiKey, httpOptions: { timeout: this.timeoutMs } });
      return await measureReviewStage('gemini_generation', requestId, async () => {
        const response = await withGeminiTransientRetries({
          requestId,
          timeoutMs: requestTimeoutMs,
          call: (attemptTimeoutMs) => ai.interactions.create({
            model: this.model,
            system_instruction: systemInstruction,
            input: buildReviewInput(input),
            response_format: { type: 'text', mime_type: 'application/json', schema: z.toJSONSchema(reviewOutputSchema) },
            generation_config: { max_output_tokens: MAX_GENERATION_OUTPUT_TOKENS },
            store: false,
          }, { timeout_ms: attemptTimeoutMs, retries: { strategy: 'none' }, retry_codes: [] }),
        });
        if (response.status !== 'completed') throw new GeminiProviderError('invalid_response');
        try { return parseReviewOutput(response.output_text); }
        catch { throw new GeminiProviderError('invalid_response'); }
      }, logger, undefined, (error) => error instanceof GeminiProviderError
        ? { category: error.kind, sdkErrorClass: error.name, ...error.diagnostic }
        : inspectGeminiError(error));
    } catch (error: unknown) {
      if (error instanceof GeminiUnavailableError || error instanceof GeminiProviderError) throw error;
      const diagnostic = inspectGeminiError(error);
      throw new GeminiProviderError(classifyGeminiProviderError(error), diagnostic);
    }
  }
}

export const geminiReviewService = new GeminiReviewService();
