import { describe, expect, it } from 'vitest'
import { BlockAssembler, EMPTY_RESPONSE_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { DONE } from '../src/sse.ts'
import { mapUsage, translate } from '../src/translate.ts'

async function* feed(...payloads: (string | object)[]): AsyncGenerator<string> {
  for (const payload of payloads) {
    yield typeof payload === 'string' ? payload : JSON.stringify(payload)
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

describe('mapUsage', () => {
  it('subtracts cached input and keeps optional reasoning', () => {
    expect(mapUsage({
      input_tokens: 10,
      output_tokens: 4,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens_details: { reasoning_tokens: 1 },
    })).toEqual({ inputTokens: 7, outputTokens: 4, cacheReadTokens: 3, reasoningTokens: 1 })
  })

  it('accepts the chat-completions spelling', () => {
    expect(mapUsage({ prompt_tokens: 2, completion_tokens: 1 })).toEqual({
      inputTokens: 2,
      outputTokens: 1,
    })
  })

  it('treats a missing usage object as zero tokens', () => {
    expect(mapUsage({})).toEqual({ inputTokens: 0, outputTokens: 0 })
  })
})

describe('translate', () => {
  it('streams text and defers finish to DONE', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.output_text.delta', delta: 'Hel' },
      { type: 'response.output_text.delta', delta: 'lo' },
      { type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 2 } } },
      DONE,
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Hel' },
      { type: 'text-delta', index: 0, text: 'lo' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello' } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('assembles into the message BlockAssembler expects', async () => {
    const assembler = new BlockAssembler()
    for await (const chunk of translate(feed(
      { type: 'response.output_text.delta', delta: 'hi' },
      { type: 'response.completed' },
      DONE,
    ))) {
      assembler.push(chunk)
    }
    expect(assembler.message().content).toEqual([{ type: 'text', text: 'hi' }])
    expect(assembler.finish).toEqual({ kind: 'stop' })
  })

  it('finishes stop when DONE arrives without a terminal event', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.output_text.delta', delta: 'ok' },
      DONE,
    )))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('streams reasoning then text', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.reasoning_text.delta', delta: 'think' },
      { type: 'response.reasoning_text.delta', delta: 'ing' },
      { type: 'response.output_text.delta', delta: 'answer' },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks.filter(chunk => chunk.type === 'reasoning-delta')).toEqual([
      { type: 'reasoning-delta', index: 0, text: 'think' },
      { type: 'reasoning-delta', index: 0, text: 'ing' },
    ])
  })

  it('ignores empty deltas and events without a type', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.output_text.delta', delta: '' },
      { delta: 'no-type' },
      { type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([
      { type: 'text-delta', index: 0, text: 'ok' },
    ])
  })

  it('streams a function call from item.added then argument deltas', async () => {
    const chunks = await collect(translate(feed(
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'ping' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"x":' },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '1}' },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'ping', argumentsDelta: '{"x":' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'ping', argumentsDelta: '1}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'ping', arguments: '{"x":1}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
  })

  it('starts a tool block from argument deltas and later item metadata', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.function_call_arguments.delta', item_id: 'fc_2', delta: '{}' },
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', id: 'fc_2', call_id: 'call-2', name: 'pong', arguments: '{}' },
      },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks[0]).toEqual({ type: 'block-start', index: 0, blockType: 'tool-call' })
    expect(chunks.some(chunk => chunk.type === 'block-start' && chunk.index === 0)).toBe(true)
    expect(chunks.filter(chunk => chunk.type === 'block-start')).toHaveLength(1)
  })

  it('opens a tool from arguments when no item_id is known yet', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.function_call_arguments.delta', delta: '{"a":1}' },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks[0]).toEqual({ type: 'block-start', index: 0, blockType: 'tool-call' })
  })

  it('aliases a tool block across call_id, item_id, and item.id', async () => {
    const chunks = await collect(translate(feed(
      {
        type: 'response.output_item.added',
        item_id: 'item-1',
        item: { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'ping' },
      },
      { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{}' },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks.filter(chunk => chunk.type === 'block-start')).toHaveLength(1)
    expect(chunks).toContainEqual({
      type: 'tool-call-delta',
      index: 0,
      id: 'call-1',
      name: 'ping',
      argumentsDelta: '{}',
    })
  })

  it('emits a tool-call delta without id or name when the item omitted them', async () => {
    const chunks = await collect(translate(feed(
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', arguments: '{"z":1}' },
      },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks).toContainEqual({
      type: 'tool-call-delta',
      index: 0,
      id: '',
      argumentsDelta: '{"z":1}',
    })
  })

  it('replays inline arguments on item.added', async () => {
    const chunks = await collect(translate(feed(
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', id: 'fc_3', call_id: 'c3', name: 'x', arguments: '{"z":1}' },
      },
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks).toContainEqual({
      type: 'tool-call-delta',
      index: 0,
      id: 'c3',
      name: 'x',
      argumentsDelta: '{"z":1}',
    })
  })

  it('maps failed and incomplete terminals', async () => {
    const failed = await collect(translate(feed(
      { type: 'response.failed', response: { error: { message: 'boom', code: 'SERVER' } } },
      DONE,
    )))
    expect(failed.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER' } },
    })

    const max = await collect(translate(feed(
      { type: 'response.output_text.delta', delta: 'x' },
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
      DONE,
    )))
    expect(max.at(-1)).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })

    const other = await collect(translate(feed(
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } },
      DONE,
    )))
    expect(other.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'CONTENT_FILTER' } },
    })

    const bareFail = await collect(translate(feed(
      { type: 'response.failed' },
      DONE,
    )))
    expect(bareFail.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'Codex response failed', code: 'SERVER' } },
    })

    const bareIncomplete = await collect(translate(feed(
      { type: 'response.incomplete' },
      DONE,
    )))
    expect(bareIncomplete.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'INCOMPLETE' } },
    })
  })

  it('turns an empty completed stream into EMPTY_RESPONSE', async () => {
    const chunks = await collect(translate(feed(
      { type: 'response.completed' },
      DONE,
    )))
    expect(chunks).toEqual([{
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
      },
    }])
  })

  it('throws on malformed JSON and a stream that never sends DONE', async () => {
    await expect(collect(translate(feed('not-json')))).rejects.toBeInstanceOf(LlmError)
    await expect(collect(translate(feed({ type: 'response.completed' })))).rejects.toMatchObject({
      code: 'STREAM_CLOSED',
    })
  })
})
