import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../src/config/logger';
import { AIReviewService, type AIReviewConfig } from '../src/modules/reviews/ai-review.service';
import { GroqReviewProvider } from '../src/modules/reviews/groq.provider';
import { OllamaReviewProvider } from '../src/modules/reviews/ollama.provider';
import { ReviewProviderError, type ReviewGenerationInput, type ReviewOutput, type ReviewProvider, type ReviewProviderFailureKind } from '../src/modules/reviews/review-contract';
import type { FixGenerationInput, FixOutput } from '../src/modules/reviews/fixpilot.contract';

const input: ReviewGenerationInput = { title: 'Synthetic title', baseBranch: 'main', headBranch: 'topic', files: [] };
const validOutput: ReviewOutput = { summary: 'No issues found.', overallRisk: 'low', findings: [] };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ollamaBody = (content: string) => ({ message: { content } });
const groqBody = (content: string) => ({ choices: [{ message: { content } }] });
const fixInput: FixGenerationInput = { title: 'Synthetic issue', description: 'A value may be missing.', severity: 'medium', category: 'bug', evidence: 'value.trim()', recommendation: 'Validate the value.', filePath: 'src/example.ts', lineNumber: 4, headSha: 'a'.repeat(40), source: 'value.trim();' };
const fixOutput: FixOutput = { safe: true, explanation: 'Check the value before trimming.', originalSnippet: 'value.trim();', replacementSnippet: "typeof value === 'string' ? value.trim() : '';" };

const config: AIReviewConfig = {
  provider: 'ollama', fallbackProvider: 'groq', allowProviderFallback: false,
  ollamaBaseUrl: 'http://127.0.0.1:11434', ollamaModel: 'qwen2.5-coder:7b-instruct', ollamaTimeoutMs: 2_000,
  groqApiKey: 'synthetic-test-key', groqModel: 'openai/gpt-oss-120b', groqTimeoutMs: 2_000,
};

function fakeProvider(name: 'ollama' | 'groq', model: string, generate: ReviewProvider['generate']): ReviewProvider {
  return { name, model, generate };
}

afterEach(() => vi.restoreAllMocks());

describe('Ollama and Groq provider adapters', () => {
  it('reuses configured provider routing for FixPilot and falls back only when enabled', async () => {
    const primary = { name: 'groq', model: config.groqModel, generate: vi.fn().mockResolvedValue(validOutput),
      generateFix: vi.fn().mockRejectedValue(new ReviewProviderError('groq', config.groqModel, 'rate_limited', { category: 'rate_limited', httpStatus: 429 })) } as ReviewProvider & { generateFix: NonNullable<ReviewProvider['generate']> };
    const backup = { name: 'ollama', model: config.ollamaModel, generate: vi.fn().mockResolvedValue(validOutput), generateFix: vi.fn().mockResolvedValue(fixOutput) } as ReviewProvider & { generateFix: typeof primary.generateFix };
    const service = new AIReviewService({ ...config, provider: 'groq', fallbackProvider: 'ollama', allowProviderFallback: true }, { groq: primary, ollama: backup });
    await expect(service.generateFix(fixInput, 'fix-test', 2_000)).resolves.toEqual(fixOutput);
    expect(primary.generateFix).toHaveBeenCalledOnce();
    expect(backup.generateFix).toHaveBeenCalledWith(fixInput, expect.objectContaining({ attempt: 2 }));

    const noFallback = new AIReviewService({ ...config, provider: 'groq', fallbackProvider: 'ollama', allowProviderFallback: false }, { groq: primary, ollama: backup });
    await expect(noFallback.generateFix(fixInput, 'fix-test', 2_000)).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('sends a strict FixPilot JSON schema to Ollama and validates the snippets', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(ollamaBody(JSON.stringify(fixOutput))));
    const provider = new OllamaReviewProvider({ baseUrl: config.ollamaBaseUrl, model: config.ollamaModel, fetchImpl: fetchMock });
    await expect(provider.generateFix(fixInput, { timeoutMs: 1_000, attempt: 1 })).resolves.toEqual(fixOutput);
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { format: { type: string; additionalProperties: boolean }; messages: Array<{ role: string; content: string }>; options: { temperature: number; seed: number } };
    expect(request.format).toMatchObject({ type: 'object', additionalProperties: false });
    expect(request.messages[0]?.content).toContain('repository data');
    expect(request.messages[0]?.content).toContain('not applied, pushed, or tested');
    expect(request.options).toEqual({ temperature: 0, seed: 42 });
  });

  it('sends Groq structured fix output and rejects invalid provider responses', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(groqBody(JSON.stringify(fixOutput))));
    const provider = new GroqReviewProvider({ apiKey: config.groqApiKey!, model: config.groqModel, fetchImpl: fetchMock });
    await expect(provider.generateFix(fixInput, { timeoutMs: 1_000, attempt: 1 })).resolves.toEqual(fixOutput);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { response_format: { json_schema: { strict: boolean } } };
    expect(body.response_format.json_schema.strict).toBe(true);
    const invalid = new GroqReviewProvider({ apiKey: config.groqApiKey!, model: config.groqModel,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response(groqBody(JSON.stringify({ safe: true, explanation: 'x', originalSnippet: 'x', replacementSnippet: 'x', anotherFile: 'bad' })))) });
    await expect(invalid.generateFix(fixInput, { timeoutMs: 1_000, attempt: 1 })).rejects.toMatchObject({ kind: 'invalid_output' });
  });

  it('sends Ollama native structured output and validates the returned review', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(ollamaBody(JSON.stringify(validOutput))));
    const provider = new OllamaReviewProvider({ baseUrl: 'http://127.0.0.1:11434/', model: config.ollamaModel, fetchImpl: fetchMock });
    await expect(provider.generate(input, { timeoutMs: 1_000, attempt: 1 })).resolves.toEqual(validOutput);
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:11434/api/chat', expect.objectContaining({ method: 'POST' }));
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { stream: boolean; format: { type?: string }; messages: Array<{ role: string; content: string }>; options: { temperature: number; seed: number } };
    expect(request.stream).toBe(false);
    expect(request.format.type).toBe('object');
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]?.content).toContain('Review every independently changed code section in the entire supplied diff');
    expect(request.messages[0]?.content).toContain('probability-distribution errors, biased random sampling');
    expect(request.messages[0]?.content).toContain('incorrect use of Math.round(), Math.floor(), or Math.random()');
    expect(request.messages[0]?.content).toContain('incorrect inclusive/exclusive index boundaries');
    expect(request.messages[0]?.content).toContain('non-uniform selection and sampling errors');
    expect(request.messages[0]?.content).toContain('incorrect range calculations in algorithms');
    expect(request.messages[0]?.content).toContain('Assess probability and randomization logic only when the supplied changed code provides concrete evidence');
    expect(request.messages[0]?.content).toContain('After the initial review, perform a second pass specifically for security vulnerabilities');
    expect(request.messages[0]?.content).toContain('There is no target or minimum finding count');
    expect(request.messages[0]?.content).toContain('For numeric edge cases, identify the relevant input condition and actual runtime result, including NaN or Infinity where applicable');
    expect(request.options).toEqual({ temperature: 0, seed: 42 });
  });

  it.each([
    ['unavailable', 503, 'unavailable'],
    ['invalid JSON', 200, 'invalid_output'],
    ['schema-invalid JSON', 200, 'invalid_output'],
  ] as const)('classifies Ollama %s responses safely', async (_label, status, kind) => {
    const body = status === 503 ? { error: 'sensitive raw provider response' }
      : ollamaBody(_label === 'invalid JSON' ? '{bad json' : JSON.stringify({ summary: 'missing required fields' }));
    const provider = new OllamaReviewProvider({ baseUrl: config.ollamaBaseUrl, model: config.ollamaModel, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response(body, status)) });
    await expect(provider.generate(input, { timeoutMs: 1_000, attempt: 1 })).rejects.toMatchObject({ kind });
  });

  it('classifies Ollama timeout without exposing the underlying message', async () => {
    const failure = Object.assign(new Error('private source and credential'), { name: 'TimeoutError', cause: Object.assign(new Error('private'), { code: 'ETIMEDOUT' }) });
    const provider = new OllamaReviewProvider({ baseUrl: config.ollamaBaseUrl, model: config.ollamaModel, fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(failure) });
    await expect(provider.generate(input, { timeoutMs: 10, attempt: 1 })).rejects.toMatchObject({ kind: 'timeout', diagnostic: { category: 'timeout' } });
  });

  it('uses Groq strict JSON schema mode and validates its response', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(groqBody(JSON.stringify(validOutput))));
    const provider = new GroqReviewProvider({ apiKey: config.groqApiKey!, model: config.groqModel, fetchImpl: fetchMock });
    await expect(provider.generate(input, { timeoutMs: 1_000, attempt: 2 })).resolves.toEqual(validOutput);
    const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      model: string;
      response_format: { type: string; json_schema: { strict: boolean } };
      messages: Array<{ role: string; content: string }>;
    };
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: `Bearer ${config.groqApiKey}` });
    expect(request.model).toBe(config.groqModel);
    expect(request.response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });
    expect(request.messages[0]?.content).toContain('Review every independently changed code section in the entire supplied diff');
    expect(request.messages[0]?.content).toContain('probability-distribution errors, biased random sampling');
    expect(request.messages[0]?.content).toContain('incorrect use of Math.round(), Math.floor(), or Math.random()');
    expect(request.messages[0]?.content).toContain('incorrect inclusive/exclusive index boundaries');
    expect(request.messages[0]?.content).toContain('non-uniform selection and sampling errors');
    expect(request.messages[0]?.content).toContain('incorrect range calculations in algorithms');
    expect(request.messages[0]?.content).toContain('Assess probability and randomization logic only when the supplied changed code provides concrete evidence');
    expect(request.messages[0]?.content).toContain('After the initial review, perform a second pass specifically for security vulnerabilities');
    expect(request.messages[0]?.content).toContain('There is no target or minimum finding count');
  });

  it.each([
    [429, 'rate_limited'], [401, 'unauthorized'], [503, 'unavailable'],
  ] as const)('classifies Groq HTTP %s', async (status, kind) => {
    const provider = new GroqReviewProvider({ apiKey: config.groqApiKey!, model: config.groqModel, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('sensitive response body', { status })) });
    await expect(provider.generate(input, { timeoutMs: 1_000, attempt: 2 })).rejects.toMatchObject({ kind, diagnostic: { httpStatus: status } });
  });
});

describe('AI provider fallback orchestration', () => {
  const groqPrimary = { ...config, provider: 'groq' as const, fallbackProvider: 'ollama' as const, allowProviderFallback: true };
  const providerFailure = (provider: 'groq' | 'ollama', model: string, kind: ReviewProviderFailureKind, diagnostic: { category: string; httpStatus?: number; networkCode?: string }) => new ReviewProviderError(provider, model, kind, diagnostic);

  it('uses Groq as primary and attributes a successful response to its model', async () => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockResolvedValue(validOutput));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockResolvedValue(validOutput));
    const selected = vi.fn();
    const service = new AIReviewService(groqPrimary, { groq, ollama });
    await expect(service.generate(input, undefined, undefined, selected)).resolves.toEqual(validOutput);
    expect(groq.generate).toHaveBeenCalledTimes(1);
    expect(ollama.generate).not.toHaveBeenCalled();
    expect(selected).toHaveBeenCalledExactlyOnceWith('groq', config.groqModel);
  });

  it.each([
    ['HTTP 429 rate limit', 'rate_limited' as const, { category: 'rate_limited', httpStatus: 429 }],
    ['HTTP 503 outage', 'unavailable' as const, { category: 'unavailable', httpStatus: 503 }],
    ['provider timeout', 'timeout' as const, { category: 'timeout' }],
    ['connection failure', 'unavailable' as const, { category: 'network_error', networkCode: 'ECONNREFUSED' }],
  ])('uses Ollama backup after Groq %s', async (_label, kind, diagnostic) => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockRejectedValue(providerFailure('groq', config.groqModel, kind, diagnostic)));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockResolvedValue(validOutput));
    const selected = vi.fn();
    const service = new AIReviewService(groqPrimary, { groq, ollama });
    await expect(service.generate(input, undefined, undefined, selected)).resolves.toEqual(validOutput);
    expect(groq.generate).toHaveBeenCalledTimes(1);
    expect(ollama.generate).toHaveBeenCalledExactlyOnceWith(input, expect.objectContaining({ attempt: 2, timeoutMs: config.ollamaTimeoutMs }));
    expect(selected).toHaveBeenCalledExactlyOnceWith('ollama', config.ollamaModel);
  });

  it('does not use Ollama backup while provider fallback is disabled', async () => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockRejectedValue(providerFailure('groq', config.groqModel, 'rate_limited', { category: 'rate_limited', httpStatus: 429 })));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockResolvedValue(validOutput));
    const service = new AIReviewService({ ...groqPrimary, allowProviderFallback: false }, { groq, ollama });
    await expect(service.generate(input)).rejects.toMatchObject({ provider: 'groq', kind: 'rate_limited' });
    expect(groq.generate).toHaveBeenCalledTimes(1);
    expect(ollama.generate).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid output schema', providerFailure('groq', config.groqModel, 'invalid_output', { category: 'invalid_model_output' })],
    ['malformed request', providerFailure('groq', config.groqModel, 'request_failed', { category: 'request_failed', httpStatus: 400 })],
    ['authorization failure', providerFailure('groq', config.groqModel, 'unauthorized', { category: 'unauthorized', httpStatus: 401 })],
    ['non-transient server failure', providerFailure('groq', config.groqModel, 'unavailable', { category: 'unavailable', httpStatus: 501 })],
  ])('does not fall back for %s', async (_label, error) => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockRejectedValue(error));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockResolvedValue(validOutput));
    const service = new AIReviewService(groqPrimary, { groq, ollama });
    await expect(service.generate(input)).rejects.toBe(error);
    expect(ollama.generate).not.toHaveBeenCalled();
  });

  it('does not invoke Groq after Ollama returns invalid model output', async () => {
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockRejectedValue(providerFailure('ollama', config.ollamaModel, 'invalid_output', { category: 'invalid_model_output' })));
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockResolvedValue(validOutput));
    const service = new AIReviewService({ ...config, allowProviderFallback: true }, { ollama, groq });
    await expect(service.generate(input)).rejects.toMatchObject({ provider: 'ollama', kind: 'invalid_output' });
    expect(ollama.generate).toHaveBeenCalledTimes(1);
    expect(groq.generate).not.toHaveBeenCalled();
  });

  it('returns the backup validation failure without a third request', async () => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockRejectedValue(providerFailure('groq', config.groqModel, 'unavailable', { category: 'unavailable', httpStatus: 503 })));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockRejectedValue(providerFailure('ollama', config.ollamaModel, 'invalid_output', { category: 'invalid_model_output' })));
    const selected = vi.fn();
    const service = new AIReviewService(groqPrimary, { groq, ollama });
    await expect(service.generate(input, undefined, undefined, selected)).rejects.toMatchObject({ provider: 'ollama', kind: 'invalid_output' });
    expect(groq.generate).toHaveBeenCalledTimes(1);
    expect(ollama.generate).toHaveBeenCalledTimes(1);
    expect(selected).not.toHaveBeenCalled();
  });

  it('returns a safe failure when both providers are unavailable without duplicate generations', async () => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn().mockRejectedValue(providerFailure('groq', config.groqModel, 'unavailable', { category: 'unavailable', httpStatus: 503 })));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockRejectedValue(providerFailure('ollama', config.ollamaModel, 'unavailable', { category: 'unavailable', httpStatus: 503 })));
    const service = new AIReviewService(groqPrimary, { groq, ollama });
    await expect(service.generate(input)).rejects.toMatchObject({ provider: 'ollama', kind: 'unavailable' });
    expect(groq.generate).toHaveBeenCalledTimes(1);
    expect(ollama.generate).toHaveBeenCalledTimes(1);
  });

  it('does not start a backup request after the overall deadline expires', async () => {
    const groq = fakeProvider('groq', config.groqModel, vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 110));
      throw providerFailure('groq', config.groqModel, 'unavailable', { category: 'unavailable', httpStatus: 503 });
    }));
    const ollama = fakeProvider('ollama', config.ollamaModel, vi.fn().mockResolvedValue(validOutput));
    const service = new AIReviewService(groqPrimary, { groq, ollama });
    await expect(service.generate(input, undefined, 100)).rejects.toMatchObject({ kind: 'timeout' });
    expect(ollama.generate).not.toHaveBeenCalled();
  });

  it('logs only safe provider diagnostics, never keys, prompts, output or provider response bodies', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    const secret = 'do-not-log-secret-value';
    const provider = new GroqReviewProvider({
      apiKey: secret,
      model: config.groqModel,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response(`provider body ${secret}`, { status: 401 })),
    });
    await expect(provider.generate({ ...input, title: `private prompt ${secret}` }, { timeoutMs: 1_000, attempt: 2 })).rejects.toBeInstanceOf(ReviewProviderError);
    const logged = JSON.stringify([...warn.mock.calls, ...info.mock.calls]);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('provider body');
    expect(logged).not.toContain('private prompt');
    expect(logged).toContain('unauthorized');
  });
});
