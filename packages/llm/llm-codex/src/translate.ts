/**
 * Translate Codex Responses SSE events into the harness `StreamChunk` protocol.
 * Finish reason and the latest usage are deferred until `[DONE]`, so `usage`
 * always precedes `finish` and nothing follows `finish`.
 *
 * @module dsh-llm-codex/translate
 */

import { CallId, EMPTY_RESPONSE_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { DONE } from './sse.ts'
import type { WireEvent, WireOutputItem, WireUsage } from './types.ts'

/** One open block under assembly. */
interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  started: boolean
  callId?: string
  name?: string
  itemId?: string
}

/**
 * Map Responses usage fields. `input_tokens` may include cache hits; the
 * harness TokenUsage convention is disjoint counts.
 * @param usage - wire usage from a terminal Responses event.
 * @returns disjoint harness counts; cache/reasoning fields present only when the wire reported them.
 */
export function mapUsage(usage: WireUsage): TokenUsage {
  const input = usage.input_tokens ?? usage.prompt_tokens ?? 0
  const output = usage.output_tokens ?? usage.completion_tokens ?? 0
  const cacheRead = usage.input_tokens_details?.cached_tokens
  const reasoning = usage.output_tokens_details?.reasoning_tokens
  return {
    inputTokens: input - (cacheRead ?? 0),
    outputTokens: output,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

/** Assemble the final ContentBlock for one open block. */
function closeBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning': return { type: 'reasoning', text: block.text }
    case 'tool-call': return {
      type: 'tool-call',
      id: CallId(block.callId ?? ''),
      name: block.name ?? '',
      arguments: block.text,
    }
  }
}

function eventType(event: WireEvent): string {
  return typeof event.type === 'string' ? event.type : ''
}

function isTextDelta(type: string): boolean {
  return type === 'response.output_text.delta' || type.endsWith('output_text.delta')
}

function isReasoningDelta(type: string): boolean {
  return type.includes('reasoning') && type.endsWith('.delta')
}

function isArgumentsDelta(type: string): boolean {
  return type === 'response.function_call_arguments.delta'
    || type.endsWith('function_call_arguments.delta')
}

/**
 * Consume SSE data payloads (ending with `[DONE]`) and yield StreamChunks.
 * Malformed JSON payloads abort the stream with `MALFORMED_RESPONSE`.
 * @param payloads - SSE data payloads from {@link parseSse}, `[DONE]`-terminated.
 * @returns deltas as they arrive; `block-end`s, `usage`, and `finish` are deferred to `[DONE]`.
 */
export async function* translate(payloads: AsyncIterable<string>): AsyncGenerator<StreamChunk> {
  let nextIndex = 0
  let textBlock: OpenBlock | undefined
  let reasoningBlock: OpenBlock | undefined
  const toolBlocks = new Map<string, OpenBlock>()
  const order: OpenBlock[] = []
  let pendingFinish: FinishReason | undefined
  let pendingUsage: TokenUsage | undefined

  function open(kind: OpenBlock['kind']): OpenBlock {
    const block: OpenBlock = { index: nextIndex++, kind, text: '', started: false }
    order.push(block)
    return block
  }

  function toolKey(event: WireEvent, item?: WireOutputItem): string {
    return item?.call_id ?? event.item_id ?? item?.id ?? `tool-${toolBlocks.size}`
  }

  function existingTool(event: WireEvent, item?: WireOutputItem): OpenBlock | undefined {
    for (const key of [item?.call_id, event.item_id, item?.id]) {
      if (key === undefined) continue
      const hit = toolBlocks.get(key)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  function aliasTool(block: OpenBlock, event: WireEvent, item?: WireOutputItem): void {
    const key = toolKey(event, item)
    toolBlocks.set(key, block)
    if (event.item_id !== undefined) toolBlocks.set(event.item_id, block)
    if (item?.id !== undefined) toolBlocks.set(item.id, block)
    if (item?.call_id !== undefined) toolBlocks.set(item.call_id, block)
  }

  function ensureTool(event: WireEvent, item?: WireOutputItem): OpenBlock {
    let block = existingTool(event, item)
    if (block === undefined) {
      block = open('tool-call')
      const itemId = item?.id ?? event.item_id
      if (itemId !== undefined) block.itemId = itemId
    }
    aliasTool(block, event, item)
    if (item?.call_id !== undefined) block.callId = item.call_id
    if (item?.name !== undefined) block.name = item.name
    if (typeof item?.arguments === 'string' && item.arguments.length > 0 && block.text.length === 0) {
      block.text = item.arguments
    }
    return block
  }

  for await (const payload of payloads) {
    if (payload === DONE) {
      for (const block of order) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
      }
      if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
      const reason = pendingFinish ?? { kind: 'stop' as const }
      yield {
        type: 'finish',
        reason: reason.kind === 'stop' && order.length === 0
          ? {
            kind: 'error',
            failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
          }
          : reason,
      }
      return
    }

    let event: WireEvent
    try {
      event = JSON.parse(payload) as WireEvent
    } catch {
      throw new LlmError(`malformed SSE payload: ${payload.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }

    const type = eventType(event)
    const delta = typeof event.delta === 'string' ? event.delta : ''

    if (isTextDelta(type) && delta.length > 0) {
      if (textBlock === undefined) {
        textBlock = open('text')
        textBlock.started = true
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
      }
      textBlock.text += delta
      yield { type: 'text-delta', index: textBlock.index, text: delta }
      continue
    }

    if (isReasoningDelta(type) && delta.length > 0) {
      if (reasoningBlock === undefined) {
        reasoningBlock = open('reasoning')
        reasoningBlock.started = true
        yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
      }
      reasoningBlock.text += delta
      yield { type: 'reasoning-delta', index: reasoningBlock.index, text: delta }
      continue
    }

    if (event.item?.type === 'function_call') {
      const block = ensureTool(event, event.item)
      if (!block.started) {
        block.started = true
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        if (block.text.length > 0) {
          yield {
            type: 'tool-call-delta',
            index: block.index,
            id: CallId(block.callId ?? ''),
            ...block.name !== undefined ? { name: block.name } : {},
            argumentsDelta: block.text,
          }
        }
      }
      continue
    }

    if (isArgumentsDelta(type) && delta.length > 0) {
      const existing = event.item_id === undefined ? undefined : toolBlocks.get(event.item_id)
      const block = existing ?? ensureTool(event, event.item)
      if (!block.started) {
        block.started = true
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
      }
      block.text += delta
      yield {
        type: 'tool-call-delta',
        index: block.index,
        id: CallId(block.callId ?? ''),
        ...block.name !== undefined ? { name: block.name } : {},
        argumentsDelta: delta,
      }
      continue
    }

    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      if (event.response?.usage) pendingUsage = mapUsage(event.response.usage)
      if (type === 'response.failed') {
        pendingFinish = {
          kind: 'error',
          failure: {
            message: event.response?.error?.message ?? 'Codex response failed',
            code: event.response?.error?.code ?? 'SERVER',
          },
        }
        continue
      }
      if (type === 'response.incomplete') {
        const reason = event.response?.incomplete_details?.reason
        pendingFinish = reason === 'max_output_tokens'
          ? { kind: 'max-tokens' }
          : {
            kind: 'error',
            failure: { message: `model stopped: ${reason ?? 'incomplete'}`, code: (reason ?? 'incomplete').toUpperCase() },
          }
        continue
      }
      pendingFinish = toolBlocks.size > 0 ? { kind: 'tool-calls' } : { kind: 'stop' }
    }
  }

  throw new LlmError('SSE payload stream ended without [DONE]', 'STREAM_CLOSED')
}
