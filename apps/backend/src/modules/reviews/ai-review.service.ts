import { performance } from 'node:perf_hooks';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { GroqReviewProvider } from './groq.provider';
import { OllamaReviewProvider } from './ollama.provider';
import { ReviewProviderError, type ReviewGenerationInput, type ReviewGenerator, type ReviewOutput, type ReviewProvider } from './review-contract';
import type { FixGenerationInput, FixOutput } from './fixpilot.contract';

const transientProviderStatuses = new Set([500, 502, 503, 504, 529]);

export interface AIReviewConfig {
  provider: 'ollama' | 'groq';
  fallbackProvider: 'ollama' | 'groq';
  allowProviderFallback: boolean;
  ollamaBaseUrl: string;
  ollamaModel: string;
  ollamaTimeoutMs: number;
  groqApiKey: string | undefined;
  groqModel: string;
  groqTimeoutMs: number;
}

interface ProviderSet { ollama?: ReviewProvider | undefined; groq?: ReviewProvider | undefined }
type FixCapableProvider = ReviewProvider & { generateFix?: (input: FixGenerationInput, options: { timeoutMs: number; requestId?: unknown; attempt: number }) => Promise<FixOutput> };

const defaultConfig: AIReviewConfig = {
  provider: env.AI_PROVIDER,
  fallbackProvider: env.AI_FALLBACK_PROVIDER,
  allowProviderFallback: env.AI_ALLOW_PROVIDER_FALLBACK ?? env.AI_ALLOW_CLOUD_FALLBACK,
  ollamaBaseUrl: env.OLLAMA_BASE_URL,
  ollamaModel: env.OLLAMA_MODEL,
  ollamaTimeoutMs: env.OLLAMA_TIMEOUT_MS,
  groqApiKey: env.GROQ_API_KEY,
  groqModel: env.GROQ_MODEL,
  groqTimeoutMs: env.GROQ_TIMEOUT_MS,
};

export class AIReviewService implements ReviewGenerator {
  private readonly providers: ProviderSet;

  constructor(private readonly config: AIReviewConfig = defaultConfig, providers: ProviderSet = {}) {
    this.providers = {
      ollama: providers.ollama ?? new OllamaReviewProvider({ baseUrl: config.ollamaBaseUrl, model: config.ollamaModel }),
      groq: providers.groq ?? (config.groqApiKey
        ? new GroqReviewProvider({ apiKey: config.groqApiKey, model: config.groqModel })
        : undefined),
    };
  }

  async generate(
    input: ReviewGenerationInput,
    requestId?: unknown,
    deadlineMs?: number,
    onProviderSelected?: (provider: 'ollama' | 'groq' | 'gemini', model: string) => void,
  ): Promise<ReviewOutput> {
    const startedAt = performance.now();
    const deadlineAt = deadlineMs === undefined ? Number.POSITIVE_INFINITY : startedAt + Math.max(0, deadlineMs);
    const remaining = () => Math.max(0, Math.floor(deadlineAt - performance.now()));
    const primary = this.providers[this.config.provider];
    if (!primary) {
      throw new ReviewProviderError(this.config.provider, this.config.provider === 'groq' ? this.config.groqModel : this.config.ollamaModel, 'unavailable', { category: 'provider_not_configured' });
    }
    const primaryTimeout = Math.min(this.timeoutFor(primary.name), remaining());
    if (primaryTimeout <= 0) throw new ReviewProviderError(primary.name, primary.model, 'timeout', { category: 'deadline_exceeded' });
    try {
      const result = await primary.generate(input, { timeoutMs: primaryTimeout, requestId, attempt: 1 });
      onProviderSelected?.(primary.name, primary.model);
      return result;
    } catch (error: unknown) {
      if (!(error instanceof ReviewProviderError)) throw error;
      const fallback = this.providers[this.config.fallbackProvider];
      const status = error.diagnostic?.httpStatus;
      const retryableFailure = (error.kind === 'rate_limited' && status === 429)
        || ((error.kind === 'unavailable' || error.kind === 'timeout') && status !== undefined && transientProviderStatuses.has(status))
        || (error.kind === 'timeout' && error.diagnostic?.category === 'timeout')
        || (error.kind === 'unavailable' && error.diagnostic?.category === 'network_error' && Boolean(error.diagnostic.networkCode));
      if (!this.config.allowProviderFallback || !fallback || fallback.name === primary.name || !retryableFailure) throw error;

      const fallbackTimeout = Math.min(this.timeoutFor(fallback.name), remaining());
      if (fallbackTimeout <= 0) throw new ReviewProviderError(fallback.name, fallback.model, 'timeout', { category: 'deadline_exceeded' });
      logger.warn({
        stage: 'ai_provider_fallback',
        fromProvider: primary.name,
        toProvider: fallback.name,
        primaryModel: primary.model,
        fallbackModel: fallback.model,
        primaryErrorCategory: error.diagnostic?.category ?? error.kind,
        primaryHttpStatus: error.diagnostic?.httpStatus,
        requestId: typeof requestId === 'string' || typeof requestId === 'number' ? requestId : undefined,
      }, 'Configured AI provider fallback after retryable primary failure');
      const result = await fallback.generate(input, { timeoutMs: fallbackTimeout, requestId, attempt: 2 });
      onProviderSelected?.(fallback.name, fallback.model);
      return result;
    }
  }

  async generateFix(input: FixGenerationInput, requestId?: unknown, deadlineMs?: number): Promise<FixOutput> {
    const startedAt = performance.now();
    const deadlineAt = deadlineMs === undefined ? Number.POSITIVE_INFINITY : startedAt + Math.max(0, deadlineMs);
    const remaining = () => Math.max(0, Math.floor(deadlineAt - performance.now()));
    const primary = this.providers[this.config.provider] as FixCapableProvider | undefined;
    if (!primary?.generateFix) {
      throw new ReviewProviderError(this.config.provider, primary?.model ?? this.config.groqModel, 'unavailable', { category: 'provider_not_configured' });
    }
    const primaryTimeout = Math.min(this.timeoutFor(primary.name), remaining());
    if (primaryTimeout <= 0) throw new ReviewProviderError(primary.name, primary.model, 'timeout', { category: 'deadline_exceeded' });
    try {
      return await primary.generateFix(input, { timeoutMs: primaryTimeout, requestId, attempt: 1 });
    } catch (error: unknown) {
      if (!(error instanceof ReviewProviderError)) throw error;
      const fallback = this.providers[this.config.fallbackProvider] as FixCapableProvider | undefined;
      const status = error.diagnostic?.httpStatus;
      const retryableFailure = (error.kind === 'rate_limited' && status === 429)
        || ((error.kind === 'unavailable' || error.kind === 'timeout') && status !== undefined && transientProviderStatuses.has(status))
        || (error.kind === 'timeout' && error.diagnostic?.category === 'timeout')
        || (error.kind === 'unavailable' && error.diagnostic?.category === 'network_error' && Boolean(error.diagnostic.networkCode));
      if (!this.config.allowProviderFallback || !fallback?.generateFix || fallback.name === primary.name || !retryableFailure) throw error;
      const fallbackTimeout = Math.min(this.timeoutFor(fallback.name), remaining());
      if (fallbackTimeout <= 0) throw new ReviewProviderError(fallback.name, fallback.model, 'timeout', { category: 'deadline_exceeded' });
      logger.warn({ stage: 'ai_provider_fallback', fromProvider: primary.name, toProvider: fallback.name, primaryModel: primary.model,
        fallbackModel: fallback.model, primaryErrorCategory: error.diagnostic?.category ?? error.kind, primaryHttpStatus: error.diagnostic?.httpStatus,
        requestId: typeof requestId === 'string' || typeof requestId === 'number' ? requestId : undefined }, 'Configured AI provider fallback after retryable primary failure');
      return fallback.generateFix(input, { timeoutMs: fallbackTimeout, requestId, attempt: 2 });
    }
  }

  private timeoutFor(provider: ReviewProvider['name']): number {
    return provider === 'ollama' ? this.config.ollamaTimeoutMs : this.config.groqTimeoutMs;
  }
}

export const aiReviewService = new AIReviewService();
