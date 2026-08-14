import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  ProviderRequestId,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
  createUserMessage,
  userAgent,
} from '@deepseek-ai/dsh-llm'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import * as LlmCodex from '@deepseek-ai/dsh-llm-codex'
import { CodexAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-codex'
import { httpErrorCode } from '../src/adapter.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'
import type { Behavior } from './mock-server.ts'

function jwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

let testHome: string

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'dsh-llm-codex-'))
  vi.stubEnv('DSH_HOME', testHome)
})

afterEach(async () => {
  await closeMockServers()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  rmSync(testHome, { recursive: true, force: true })
})

async function harness(baseURL: string, config: object = {}) {
  vi.stubEnv('CODEX_ACCESS_TOKEN', 'test-key')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmCodex, { baseURL, ...config })
  return ctx
}

async function drain(adapter: CodexAdapter): Promise<void> {
  for await (const _chunk of adapter.stream({
    provider: 'openai-codex',
    model: 'm',
    messages: [],
  })) { /* drain */ }
}

function adapterOf(config: Partial<LlmCodex.Config> & { apiKey?: string } = {}): CodexAdapter {
  const { apiKey, ...rest } = config
  return new CodexAdapter({
    options: () => resolveAdapterOptions(rest),
    resolveApiKey: () => Promise.resolve(apiKey ?? 'k'),
  })
}

describe('CodexAdapter against a mock server', () => {
  it('streams a text generation and sends official attribution', async () => {
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, {
      model: 'gpt-5.2-codex',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 1 })
    expect(server.requests[0]).toMatchObject({
      model: 'gpt-5.2-codex',
      stream: true,
      store: false,
      max_output_tokens: 32_000,
    })
    expect(server.headers[0]?.['user-agent']).toBe(userAgent())
    expect(server.headers[0]).not.toHaveProperty('originator')
    expect(server.headers[0]).not.toHaveProperty('http-referer')
  })

  it('sends a configured originator and a JWT account id', async () => {
    const token = jwt({ chatgpt_account_id: 'acct-9' })
    const server = await mockServer([{ kind: 'sse', events: textEvents }])
    const adapter = adapterOf({
      apiKey: token,
      baseURL: server.url,
      originator: 'deepseek-harness',
    })
    for await (const _chunk of adapter.stream({
      provider: 'openai-codex',
      model: 'gpt-5.2-codex',
      messages: [],
    })) { /* drain */ }
    expect(server.headers[0]?.originator).toBe('deepseek-harness')
    expect(server.headers[0]?.['chatgpt-account-id']).toBe('acct-9')
  })

  it('keeps an idle provider read alive through SSE comments', async () => {
    const server = await mockServer([{
      kind: 'sse',
      events: [': keep-alive', ...textEvents],
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('rethrows a protocol LlmError from the body reader', async () => {
    const server = await mockServer([{
      kind: 'sse',
      events: ['not-json', '[DONE]'],
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'MALFORMED_RESPONSE' },
    })
  })

  it('lists catalog models and resolves exact-model metadata', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    const described = await harness('http://127.0.0.1:1', {
      models: [{ id: 'custom', name: 'Custom', description: 'desc' }],
    })
    await expect(described.llm.listModels('openai-codex')).resolves.toEqual([
      {
        provider: 'openai-codex',
        id: 'custom',
        name: 'Custom',
        description: 'desc',
        inputModalities: ['text'],
      },
    ])
    await expect(ctx.llm.listModels('openai-codex')).resolves.toEqual([
      { provider: 'openai-codex', id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', inputModalities: ['text'] },
      { provider: 'openai-codex', id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex', inputModalities: ['text'] },
    ])
    await expect(ctx.llm.resolveModelInfo('openai-codex', 'gpt-5.2-codex')).resolves.toMatchObject({
      defaultMaxTokens: 32_000,
      reasoning: { defaultEffort: ReasoningEffortId('medium') },
    })
    await expect(ctx.llm.resolveModelInfo('openai-codex', 'pass-through')).resolves.toMatchObject({
      id: 'pass-through',
      inputModalities: ['text'],
    })
  })

  it.each([
    [401, 'AUTH'],
    [403, 'AUTH'],
    [429, 'RATE_LIMIT'],
    [400, 'INVALID_REQUEST'],
    [500, 'SERVER'],
  ])('maps HTTP %d to failure code %s', async (status, code) => {
    const behavior: Behavior = {
      kind: 'http-error',
      status,
      body: JSON.stringify({ error: { message: `failed with ${status}` } }),
    }
    const server = await mockServer([behavior])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.finish).toEqual({
      kind: 'error',
      failure: { message: `failed with ${status}`, code, status },
    })
  })

  it('classifies context-window and quota failures', () => {
    expect(httpErrorCode(400, { message: 'request too large for model context' }))
      .toBe(CONTEXT_WINDOW_EXCEEDED_CODE)
    expect(httpErrorCode(429, { code: 'insufficient_quota', message: 'account credits exhausted' }))
      .toBe(QUOTA_EXCEEDED_CODE)
    expect(httpErrorCode(418)).toBe('HTTP_418')
  })

  it('retains Retry-After and request id', async () => {
    const server = await mockServer([{
      kind: 'http-error',
      status: 429,
      body: JSON.stringify({ error: { message: 'slow down' } }),
      headers: { 'retry-after': '2', 'x-request-id': 'req-429' },
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.finish).toEqual({
      kind: 'error',
      failure: {
        message: 'slow down',
        code: 'RATE_LIMIT',
        status: 429,
        providerRetryAfterMs: 2_000,
        requestId: ProviderRequestId('req-429'),
      },
    })
  })

  it('parses a Retry-After HTTP date and cf-ray fallback', async () => {
    const now = 1_800_000_000_000
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const server = await mockServer([{
        kind: 'http-error',
        status: 503,
        body: JSON.stringify({ error: { message: 'later' } }),
        headers: {
          'retry-after': new Date(now + 3_000).toUTCString(),
          'cf-ray': 'ray-503',
        },
      }])
      const ctx = await harness(server.url)
      const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
      expect(result.finish).toMatchObject({
        kind: 'error',
        failure: {
          code: 'SERVER',
          providerRetryAfterMs: 3_000,
          requestId: ProviderRequestId('ray-503'),
        },
      })
    } finally {
      dateNow.mockRestore()
    }
  })

  it('ignores a zero or unparsable Retry-After', async () => {
    const zero = await mockServer([{
      kind: 'http-error',
      status: 429,
      body: JSON.stringify({ error: { message: 'wait' } }),
      headers: { 'retry-after': '0' },
    }])
    const ctx = await harness(zero.url)
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'RATE_LIMIT', status: 429 },
    })
    if (result.finish.kind !== 'error') throw new Error('expected error')
    expect(result.finish.failure.providerRetryAfterMs).toBeUndefined()

    const junk = await mockServer([{
      kind: 'http-error',
      status: 429,
      body: JSON.stringify({ error: { type: 'x' } }),
      headers: { 'retry-after': 'not-a-date', 'x-request-id': '' },
    }])
    const ctx2 = await harness(junk.url)
    const result2 = await assemble(ctx2, { model: 'gpt-5.2-codex', messages: [] })
    expect(result2.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'RATE_LIMIT', message: expect.stringMatching(/HTTP 429/) },
    })
  })

  it('keeps the status-line message for non-JSON error bodies', async () => {
    const server = await mockServer([{
      kind: 'http-error',
      status: 502,
      body: 'Bad Gateway',
      contentType: 'text/plain',
    }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'SERVER', message: expect.stringMatching(/HTTP 502/) },
    })
  })

  it('reports a transport failure with the endpoint in the message', async () => {
    const ctx = await harness('http://127.0.0.1:1')
    const result = await assemble(ctx, { model: 'gpt-5.2-codex', messages: [] })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: {
        code: 'TRANSPORT',
        message: 'Codex API request to http://127.0.0.1:1 failed',
      },
    })
  })

  it('classifies an aborted request as an aborted finish', async () => {
    const controller = new AbortController()
    controller.abort()
    const ctx = await harness('http://127.0.0.1:1')
    const result = await assemble(ctx, {
      model: 'gpt-5.2-codex',
      messages: [],
      signal: controller.signal,
    })
    expect(result.finish).toMatchObject({ kind: 'aborted', failure: { code: 'ABORTED' } })
  })

  it('throws EMPTY_RESPONSE when the response has no body', async () => {
    const adapter = adapterOf({ baseURL: 'http://127.0.0.1:1' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    )
    try {
      await expect(drain(adapter)).rejects.toThrow(/no response body/)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('wraps a mid-stream body failure as TRANSPORT', async () => {
    const cause = new TypeError('socket reset')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(cause)
        },
      }), { status: 200 }),
    )
    const adapter = adapterOf({ baseURL: 'https://example.invalid' })
    try {
      await expect(drain(adapter)).rejects.toMatchObject({
        code: 'TRANSPORT',
        message: 'Codex API stream from https://example.invalid failed',
        cause,
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('maps connection failures to TRANSPORT without losing the cause', async () => {
    const cause = new TypeError('connection refused')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(cause)
    const adapter = adapterOf({ baseURL: 'https://example.invalid' })
    try {
      await expect(drain(adapter)).rejects.toMatchObject({ code: 'TRANSPORT', cause })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('aborts the underlying body when the stream stays idle past its watchdog', async () => {
    vi.useFakeTimers()
    let stopped = false
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const signal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => {
            stopped = true
            controller.error(signal.reason)
          }, { once: true })
        },
      })
      return Promise.resolve(new Response(body, { status: 200 }))
    })
    const adapter = adapterOf({ baseURL: 'https://example.invalid', streamIdleTimeoutMs: 100 })
    try {
      const drain = (async () => {
        for await (const _chunk of adapter.stream({
          provider: 'openai-codex',
          model: 'm',
          messages: [],
        })) { /* drain */ }
      })()
      const rejected = expect(drain).rejects.toMatchObject({ code: 'TIMEOUT' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await rejected
      expect(stopped).toBe(true)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('refuses stop sequences before I/O', async () => {
    const server = await mockServer([])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, {
      model: 'gpt-5.2-codex',
      messages: [],
      stop: ['END'],
    })
    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'UNSUPPORTED' },
    })
    expect(server.requests).toHaveLength(0)
  })
})

describe('resolveAdapterOptions', () => {
  it('applies defaults and environment overrides', () => {
    const resolved = resolveAdapterOptions({})
    expect(resolved.baseURL).toBe(LlmCodex.PUBLIC_BASE_URL)
    expect(resolved.models).toHaveLength(2)
    expect(resolved.maxTokens).toBe(32_000)
  })

  it('rejects invalid catalog and numeric bounds', () => {
    expect(() => resolveAdapterOptions({ models: [{ id: '' }] })).toThrow(/non-empty/)
    expect(() => resolveAdapterOptions({ models: [{ id: 'a', name: '' }] })).toThrow(/empty name/)
    expect(() => resolveAdapterOptions({ models: [{ id: 'a', contextWindow: 0 }] })).toThrow(/contextWindow/)
    expect(() => resolveAdapterOptions({ models: [{ id: 'a', maxTokens: 0 }] })).toThrow(/maxTokens/)
    expect(() => resolveAdapterOptions({ models: [{ id: 'a' }, { id: 'a' }] })).toThrow(/duplicate/)
    expect(() => resolveAdapterOptions({ defaultContextWindow: 0 })).toThrow(/defaultContextWindow/)
    expect(() => resolveAdapterOptions({ maxTokens: 0 })).toThrow(/maxTokens/)
    expect(() => resolveAdapterOptions({ streamIdleTimeoutMs: 0 })).toThrow(/streamIdleTimeoutMs/)
    expect(() => resolveAdapterOptions({ streamIdleTimeoutMs: MAX_TIMER_DELAY_MS + 1 })).toThrow(/streamIdleTimeoutMs/)
    expect(() => resolveAdapterOptions({ authPath: '' })).toThrow(/authPath/)
  })

  it('keeps optional catalog fields and a configured originator', () => {
    const resolved = resolveAdapterOptions({
      models: [{
        id: 'custom',
        name: 'Custom',
        description: 'desc',
        contextWindow: 8_000,
        maxTokens: 1_024,
      }],
      originator: 'deepseek-harness',
      reasoningEffort: 'low',
    })
    expect(resolved.models[0]).toEqual({
      id: 'custom',
      name: 'Custom',
      description: 'desc',
      contextWindow: 8_000,
      maxTokens: 1_024,
    })
    expect(resolved.originator).toBe('deepseek-harness')
    expect(resolved.defaults.reasoningEffort).toBe('low')
  })

  it('reads CODEX_HOME and CODEX_BASE_URL from the launch environment', () => {
    const environment = createLaunchEnvironmentSnapshot([{
      source: 'process',
      values: { CODEX_HOME: '/tmp/codex-home', CODEX_BASE_URL: 'https://codex.example' },
    }])
    const resolved = resolveAdapterOptions({}, environment)
    expect(resolved.baseURL).toBe('https://codex.example')
    expect(resolved.authPath).toBe(join('/tmp/codex-home', 'auth.json'))
  })

  it('fails plugin load on an invalid entry catalog', async () => {
    vi.stubEnv('CODEX_ACCESS_TOKEN', 'test-key')
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await expect(ctx.plugin(LlmCodex, { models: [{ id: 'dup' }, { id: 'dup' }] }))
      .rejects.toThrow(/duplicate/)
  })

  it.each(['off', 'low', 'high'] as const)('publishes default effort %s', async (effort) => {
    const ctx = await harness('http://127.0.0.1:1', { reasoningEffort: effort })
    await expect(ctx.llm.resolveModelInfo('openai-codex', 'gpt-5.2-codex')).resolves.toMatchObject({
      reasoning: { defaultEffort: ReasoningEffortId(effort) },
    })
  })
})
