import { z } from 'zod';
import { buildReviewInput, parseReviewOutput, reviewOutputSchema, ReviewProviderError, systemInstruction, type ReviewGenerationInput, type ReviewOutput, type ReviewProvider } from './review-contract';
import { isAbortError, logProviderAttempt, providerError } from './review-provider-utils';
import { buildFixInput, fixOutputSchema, fixSystemInstruction, parseFixOutput, type FixGenerationInput, type FixOutput } from './fixpilot.contract';

interface OllamaProviderOptions {
  baseUrl: string;
  model: string;
  fetchImpl?: typeof fetch;
}

export class OllamaReviewProvider implements ReviewProvider {
  readonly name = 'ollama' as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaProviderOptions) {
    this.model = options.model;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async generate(input: ReviewGenerationInput, options: { timeoutMs: number; requestId?: unknown; attempt: number }): Promise<ReviewOutput> {
    const startedAt = performance.now();
    let httpStatus: number | undefined;
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(options.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: buildReviewInput(input) },
          ],
          stream: false,
          format: z.toJSONSchema(reviewOutputSchema),
          options: { temperature: 0, seed: 42 },
        }),
      });
      httpStatus = response.status;
      if (!response.ok) {
        const kind = response.status === 408 || response.status === 504 ? 'timeout'
          : response.status === 404 || response.status >= 500 ? 'unavailable'
            : response.status === 401 || response.status === 403 ? 'unauthorized'
              : response.status === 429 ? 'unavailable' : 'request_failed';
        throw providerError(this.name, this.model, kind, kind, response.status);
      }
      let payload: unknown;
      try { payload = await response.json() as unknown; }
      catch (error) { throw providerError(this.name, this.model, 'invalid_output', 'invalid_provider_response', httpStatus, error); }
      const message = payload && typeof payload === 'object' && 'message' in payload
        ? (payload as { message?: unknown }).message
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
      const response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(options.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: fixSystemInstruction },
            { role: 'user', content: buildFixInput(input) },
          ],
          stream: false,
          format: z.toJSONSchema(fixOutputSchema),
          options: { temperature: 0, seed: 42 },
        }),
      });
      httpStatus = response.status;
      if (!response.ok) {
        const kind = response.status === 408 || response.status === 504 ? 'timeout'
          : response.status === 404 || response.status >= 500 ? 'unavailable'
            : response.status === 401 || response.status === 403 ? 'unauthorized'
              : response.status === 429 ? 'unavailable' : 'request_failed';
        throw providerError(this.name, this.model, kind, kind, response.status);
      }
      const payload: unknown = await response.json();
      const message = payload && typeof payload === 'object' && 'message' in payload ? (payload as { message?: unknown }).message : undefined;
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
