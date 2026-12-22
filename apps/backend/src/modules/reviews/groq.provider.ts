import { z } from 'zod';
import { assertGroqStrictSchemaCompatibility, buildReviewInput, parseReviewOutput, reviewOutputSchema, ReviewProviderError, systemInstruction, type ReviewGenerationInput, type ReviewOutput, type ReviewProvider } from './review-contract';
import { isAbortError, logProviderAttempt, providerError } from './review-provider-utils';
import { buildFixInput, fixOutputSchema, fixSystemInstruction, parseFixOutput, type FixGenerationInput, type FixOutput } from './fixpilot.contract';

interface GroqProviderOptions {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}

export class GroqReviewProvider implements ReviewProvider {
  readonly name = 'groq' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GroqProviderOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetchImpl ?? fetch;
    assertGroqStrictSchemaCompatibility(z.toJSONSchema(reviewOutputSchema));
  }

  async generate(input: ReviewGenerationInput, options: { timeoutMs: number; requestId?: unknown; attempt: number }): Promise<ReviewOutput> {
    const startedAt = performance.now();
    let httpStatus: number | undefined;
    try {
      const response = await this.fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(options.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: buildReviewInput(input) },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'codesentinel_review',
              strict: true,
              schema: z.toJSONSchema(reviewOutputSchema),
            },
          },
          stream: false,
        }),
      });
      httpStatus = response.status;
      if (!response.ok) {
        const kind = response.status === 408 || response.status === 504 ? 'timeout'
          : response.status === 401 || response.status === 403 ? 'unauthorized'
            : response.status === 429 ? 'rate_limited'
              : response.status >= 500 ? 'unavailable' : 'request_failed';
        throw providerError(this.name, this.model, kind, kind, response.status);
      }
      let payload: unknown;
      try { payload = await response.json() as unknown; }
      catch (error) { throw providerError(this.name, this.model, 'invalid_output', 'invalid_provider_response', httpStatus, error); }
      const choices = payload && typeof payload === 'object' && 'choices' in payload
        ? (payload as { choices?: unknown }).choices
        : undefined;
      const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
      const message = firstChoice && typeof firstChoice === 'object' && 'message' in firstChoice
        ? (firstChoice as { message?: unknown }).message
        : undefined;
      const content = message && typeof message === 'object' && 'content' in message
        ? (message as { content?: unknown }).content
        : undefined;
      let review: ReviewOutput;
      try { review = parseReviewOutput(typeof content === 'string' ? content : undefined); }
      catch { throw providerError(this.name, this.model, 'invalid_output', 'invalid_model_output', httpStatus); }
      logProviderAttempt({ provider: this.name, model: this.model, attempt: options.attempt, elapsedMs: performance.now() - startedAt, requestId: options.requestId, event: 'completed', httpStatus });
      return review;
    } catch (error: unknown) {
      const failure = error instanceof ReviewProviderError
        ? error
        : providerError(this.name, this.model, isAbortError(error) ? 'timeout' : 'unavailable', isAbortError(error) ? 'timeout' : 'network_error', httpStatus, error);
      const diagnosticStatus = failure.diagnostic?.httpStatus ?? httpStatus;
      logProviderAttempt({
        provider: this.name, model: this.model, attempt: options.attempt,
        elapsedMs: performance.now() - startedAt, requestId: options.requestId, event: 'failed',
        ...(diagnosticStatus === undefined ? {} : { httpStatus: diagnosticStatus }),
        ...(failure.diagnostic === undefined ? {} : { diagnostic: failure.diagnostic }),
      });
      throw failure;
    }
  }

  async generateFix(input: FixGenerationInput, options: { timeoutMs: number; requestId?: unknown; attempt: number }): Promise<FixOutput> {
    const startedAt = performance.now();
    let httpStatus: number | undefined;
    try {
      const response = await this.fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(options.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: fixSystemInstruction },
            { role: 'user', content: buildFixInput(input) },
          ],
          response_format: { type: 'json_schema', json_schema: { name: 'codesentinel_fix_preview', strict: true, schema: z.toJSONSchema(fixOutputSchema) } },
          stream: false,
        }),
      });
      httpStatus = response.status;
      if (!response.ok) {
        const kind = response.status === 408 || response.status === 504 ? 'timeout'
          : response.status === 401 || response.status === 403 ? 'unauthorized'
            : response.status === 429 ? 'rate_limited'
              : response.status >= 500 ? 'unavailable' : 'request_failed';
        throw providerError(this.name, this.model, kind, kind, response.status);
      }
      const payload: unknown = await response.json();
      const choices = payload && typeof payload === 'object' && 'choices' in payload ? (payload as { choices?: unknown }).choices : undefined;
      const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
      const message = firstChoice && typeof firstChoice === 'object' && 'message' in firstChoice ? (firstChoice as { message?: unknown }).message : undefined;
      const content = message && typeof message === 'object' && 'content' in message ? (message as { content?: unknown }).content : undefined;
      let result: FixOutput;
      try { result = parseFixOutput(typeof content === 'string' ? content : undefined); }
      catch { throw providerError(this.name, this.model, 'invalid_output', 'invalid_model_output', httpStatus); }
      logProviderAttempt({ provider: this.name, model: this.model, attempt: options.attempt, elapsedMs: performance.now() - startedAt, requestId: options.requestId, event: 'completed', httpStatus });
      return result;
    } catch (error: unknown) {
      const failure = error instanceof ReviewProviderError
        ? error
        : providerError(this.name, this.model, isAbortError(error) ? 'timeout' : 'unavailable', isAbortError(error) ? 'timeout' : 'network_error', httpStatus, error);
      logProviderAttempt({ provider: this.name, model: this.model, attempt: options.attempt, elapsedMs: performance.now() - startedAt, requestId: options.requestId, event: 'failed', ...(failure.diagnostic?.httpStatus === undefined ? {} : { httpStatus: failure.diagnostic.httpStatus }), ...(failure.diagnostic === undefined ? {} : { diagnostic: failure.diagnostic }) });
      throw failure;
    }
  }
}
