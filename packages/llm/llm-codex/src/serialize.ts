/**
 * Serialize harness messages into Codex Responses input items. System text
 * becomes top-level `instructions`. Assistant tool calls become
 * `function_call` items; tool results become `function_call_output`. Core
 * image blocks are rejected because this wire route is text-only.
 * @module dsh-llm-codex/serialize
 */

import { contentHasImage, LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { WireInputItem, WireRequest, WireTool } from './types.ts'

/** Adapter-level request defaults (from plugin config). */
export interface RequestDefaults {
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high' | undefined
}

/** Validate the adapter-owned effort before resolving its Codex wire field. */
function reasoningEffort(
  effort: NonNullable<GenerateOptions['reasoningEffort']>,
): 'off' | 'low' | 'medium' | 'high' {
  if (effort === 'off' || effort === 'low' || effort === 'medium' || effort === 'high') {
    return effort as 'off' | 'low' | 'medium' | 'high'
  }
  throw new LlmError(
    `Codex does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

/** Join the text blocks of a message. */
function flattenText(blocks: ContentBlock[]): string {
  return blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Reject core image content before any text-flattening path can silently erase it. */
function assertTextOnly(blocks: readonly ContentBlock[]): void {
  if (contentHasImage(blocks)) {
    throw new LlmError('The Codex Responses adapter does not support image content.', 'UNSUPPORTED_CONTENT')
  }
}

/**
 * Split harness history into Responses `instructions` and `input`.
 * History `system` messages append to the request system slot.
 * @param messages - the harness conversation, in order.
 * @param system - optional request-level system prompt.
 * @returns instructions string plus Responses input items.
 */
export function serializeMessages(
  messages: Message[],
  system?: string,
): { instructions: string; input: WireInputItem[] } {
  const instructionParts: string[] = []
  if (system !== undefined && system.length > 0) instructionParts.push(system)
  const input: WireInputItem[] = []
  for (const message of messages) {
    assertTextOnly(message.content)
    if (message.role === 'system') {
      const text = flattenText(message.content)
      if (text.length > 0) instructionParts.push(text)
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = message.content.filter(block => block.type === 'tool-call')
      for (const call of toolCalls) {
        input.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        })
      }
      const text = flattenText(message.content)
      if (text.length > 0) input.push({ role: 'assistant', content: text })
      continue
    }
    const toolResults = message.content.filter(block => block.type === 'tool-result')
    const text = flattenText(message.content)
    if (text.length > 0 || toolResults.length === 0) {
      input.push({ role: 'user', content: text })
    }
    for (const result of toolResults) {
      input.push({
        type: 'function_call_output',
        call_id: result.toolCallId,
        output: flattenText(result.content) || '(no output)',
      })
    }
  }
  return { instructions: instructionParts.join('\n\n'), input }
}

/**
 * Build the full Responses request. Always streaming; `store` is false so
 * the Codex backend does not retain the turn. A `stop` list is unsupported.
 * @param options - the harness request.
 * @param defaults - adapter-level reasoning defaults.
 * @returns the Responses request body.
 */
export function serializeRequest(
  options: GenerateOptions,
  defaults: RequestDefaults = {},
): WireRequest {
  if (options.stop !== undefined) {
    throw new LlmError('The Codex Responses adapter does not support stop sequences.', 'UNSUPPORTED')
  }
  const { instructions, input } = serializeMessages(options.messages, options.system)
  const tools: WireTool[] | undefined = options.tools?.map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }))
  const effort = options.purpose === 'session-title'
    ? 'off' as const
    : options.reasoningEffort === undefined
      ? defaults.reasoningEffort
      : reasoningEffort(options.reasoningEffort)

  return {
    model: options.model,
    instructions,
    input,
    stream: true,
    store: false,
    ...effort !== undefined && effort !== 'off' ? { reasoning: { effort } } : {},
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
    ...options.temperature !== undefined ? { temperature: options.temperature } : {},
    ...options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens },
  }
}
