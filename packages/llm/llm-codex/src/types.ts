/**
 * Codex Responses wire format. Types only.
 *
 * Source of truth: OpenAI Responses API streaming events plus the ChatGPT
 * Codex backend (`POST {baseURL}/responses`) as exercised by the official
 * Codex CLI session file.
 *
 * @module dsh-llm-codex/types
 */

/** Request body for `POST {baseURL}/responses`. */
export interface WireRequest {
  model: string
  instructions: string
  input: WireInputItem[]
  stream: true
  store: false
  tools?: WireTool[]
  reasoning?: { effort: 'low' | 'medium' | 'high' }
  temperature?: number
  max_output_tokens?: number
}

/** One Responses input item: a role message or a function-call pair. */
export type WireInputItem =
  | WireRoleItem
  | WireFunctionCallItem
  | WireFunctionCallOutputItem

/** A user or assistant text item. */
export interface WireRoleItem {
  role: 'user' | 'assistant'
  content: string
}

/** A prior assistant function call replayed as a Responses item. */
export interface WireFunctionCallItem {
  type: 'function_call'
  call_id: string
  name: string
  arguments: string
}

/** A prior tool result replayed as a Responses item. */
export interface WireFunctionCallOutputItem {
  type: 'function_call_output'
  call_id: string
  output: string
}

/** One Responses tool schema; `parameters` is a JSON Schema object. */
export interface WireTool {
  type: 'function'
  name: string
  description: string
  parameters: Record<string, unknown>
  strict: false
}

/** One parsed SSE `data:` payload (a Responses stream event). */
export interface WireEvent {
  type?: string
  delta?: string
  item_id?: string
  item?: WireOutputItem
  response?: WireResponse
}

/** One Responses output item, streamed or attached to a terminal event. */
export interface WireOutputItem {
  type?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
}

/** Terminal `response` object on completed / failed / incomplete events. */
export interface WireResponse {
  status?: string
  usage?: WireUsage | null
  error?: { message?: string; code?: string }
  incomplete_details?: { reason?: string }
  output?: WireOutputItem[]
}

/**
 * Wire token accounting. `input_tokens` may include cache hits; `mapUsage`
 * subtracts them to keep the harness convention of disjoint counts.
 */
export interface WireUsage {
  input_tokens?: number
  output_tokens?: number
  prompt_tokens?: number
  completion_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
  output_tokens_details?: { reasoning_tokens?: number }
}

/** Non-2xx error body. */
export interface WireError {
  error?: { message?: string; type?: string; code?: string }
}
