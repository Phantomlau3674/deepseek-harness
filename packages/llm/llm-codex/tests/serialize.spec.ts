import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { CallId, ReasoningEffortId, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { serializeMessages, serializeRequest } from '../src/serialize.ts'

function request(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return { provider: 'openai-codex', model: 'gpt-5.2-codex', messages: [], ...overrides }
}

describe('serializeMessages', () => {
  it('maps user text and folds system text into instructions', () => {
    const wire = serializeMessages([
      createMessage({
        role: 'system', content: [{ type: 'text', text: 'be brief' }],
        source: { kind: 'plugin', plugin: 'test' },
      }),
      createUserMessage({
        content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ], 'top system')
    expect(wire.instructions).toBe('top system\n\nbe brief')
    expect(wire.input).toEqual([{ role: 'user', content: 'hello world' }])
  })

  it('skips empty system history', () => {
    const wire = serializeMessages([
      createMessage({
        role: 'system', content: [],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ])
    expect(wire.instructions).toBe('')
    expect(wire.input).toEqual([])
  })

  it('replays assistant text and function calls', () => {
    const wire = serializeMessages([
      createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'answer' },
          { type: 'tool-call', id: CallId('call-1'), name: 'get_weather', arguments: '{"city":"Paris"}' },
        ],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ])
    expect(wire.input).toEqual([
      { type: 'function_call', call_id: 'call-1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { role: 'assistant', content: 'answer' },
    ])
  })

  it('omits an assistant turn that carried only reasoning', () => {
    const wire = serializeMessages([
      createMessage({
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'thinking' }],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ])
    expect(wire.input).toEqual([])
  })

  it('maps tool results to function_call_output', () => {
    const wire = serializeMessages([
      createUserMessage({
        content: [
          { type: 'text', text: 'note' },
          {
            type: 'tool-result',
            toolCallId: CallId('call-1'),
            content: [{ type: 'text', text: '22C' }],
          },
          {
            type: 'tool-result',
            toolCallId: CallId('call-2'),
            content: [],
          },
        ],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ])
    expect(wire.input).toEqual([
      { role: 'user', content: 'note' },
      { type: 'function_call_output', call_id: 'call-1', output: '22C' },
      { type: 'function_call_output', call_id: 'call-2', output: '(no output)' },
    ])
  })

  it('emits a user item when the turn is only tool results', () => {
    const wire = serializeMessages([
      createUserMessage({
        content: [{
          type: 'tool-result',
          toolCallId: CallId('call-1'),
          content: [{ type: 'text', text: 'ok' }],
        }],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ])
    expect(wire.input).toEqual([
      { type: 'function_call_output', call_id: 'call-1', output: 'ok' },
    ])
  })

  it('rejects image content', () => {
    expect(() => serializeMessages([
      createUserMessage({
        content: [{
          type: 'image',
          attachment: {
            attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
            mediaType: 'image/png',
            bytes: 68,
            width: 1,
            height: 1,
          },
        }],
        source: { kind: 'plugin', plugin: 'test' },
      }),
    ])).toThrow(/does not support image content/)
  })
})

describe('serializeRequest', () => {
  it('builds a streaming Responses body', () => {
    expect(serializeRequest(request({
      system: 'sys',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
      tools: [{ name: 'ping', description: 'pong', parameters: { type: 'object' } }],
      temperature: 0.2,
      maxTokens: 16,
      reasoningEffort: ReasoningEffortId('high'),
    }))).toEqual({
      model: 'gpt-5.2-codex',
      instructions: 'sys',
      input: [{ role: 'user', content: 'hi' }],
      stream: true,
      store: false,
      reasoning: { effort: 'high' },
      tools: [{
        type: 'function',
        name: 'ping',
        description: 'pong',
        parameters: { type: 'object' },
        strict: false,
      }],
      temperature: 0.2,
      max_output_tokens: 16,
    })
  })

  it('omits reasoning when effort is off or the call is a session title', () => {
    expect(serializeRequest(request({ reasoningEffort: ReasoningEffortId('off') }))).not.toHaveProperty('reasoning')
    expect(serializeRequest(request({ purpose: 'session-title', reasoningEffort: ReasoningEffortId('high') })))
      .not.toHaveProperty('reasoning')
    expect(serializeRequest(request(), { reasoningEffort: 'medium' })).toMatchObject({
      reasoning: { effort: 'medium' },
    })
  })

  it('rejects stop sequences and unknown efforts', () => {
    expect(() => serializeRequest(request({ stop: ['END'] }))).toThrow(/stop sequences/)
    expect(() => serializeRequest(request({ reasoningEffort: ReasoningEffortId('max') })))
      .toThrow(/does not support reasoning effort/)
  })
})
