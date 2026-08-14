/**
 * Register a {@link CodexAdapter} for the `openai-codex` provider route on
 * `ctx.llm`. Connection facts resolve per request: the plugin layers its
 * `cordis.yml` entry config under the optional `llm-codex` user-settings
 * section and resolves the bearer token through the optional credential
 * seam, then the official Codex CLI session file. An in-flight stream keeps
 * the facts it started with.
 * @module @deepseek-ai/dsh-llm-codex
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { assertUsableApiKey, resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf, type LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { deepEqualJson, installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  CodexAdapter,
} from './adapter.ts'
import type { CodexCatalogModel, CodexConnectionOptions } from './adapter.ts'
import { defaultCodexAuthPath, resolveCodexAccessToken } from './oauth.ts'

export {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  CodexAdapter,
} from './adapter.ts'
export type { CodexAdapterOptions, CodexCatalogModel, CodexConnectionOptions } from './adapter.ts'
export {
  CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS,
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_TOKEN_URL,
  accessTokenIsExpiring,
  chatgptAccountId,
  decodeJwtPayload,
  defaultCodexAuthPath,
  resolveCodexAccessToken,
} from './oauth.ts'
export type { CodexAuthFile, ResolveCodexAccessTokenOptions } from './oauth.ts'
export type { RequestDefaults } from './serialize.ts'
export type * from './types.ts'

export const name = 'llm-codex'
export const inject = ['llm']

const NS = settingsNamespace('llm-codex')
const DEFAULT_API_KEY_ENV = 'CODEX_ACCESS_TOKEN'
/** The single provider route this plugin owns. */
const PROVIDER = 'openai-codex'
const CODEX_HOME_ENV = 'CODEX_HOME'
const BASE_URL_ENV = 'CODEX_BASE_URL'

const DEFAULT_MODELS: CodexCatalogModel[] = [
  { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', contextWindow: DEFAULT_CONTEXT_WINDOW },
  { id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex', contextWindow: DEFAULT_CONTEXT_WINDOW },
]

/**
 * Plugin config, validated by the same-named schemastery schema and doubling
 * as the `llm-codex` settings-section shape. Every field is optional in yml:
 * a missing override key falls through to the Codex CLI session file at each
 * request (a request without any token fails with `MISSING_CREDENTIAL`, not
 * at plugin load).
 */
export interface Config {
  /** Credential reference resolved per request before the session file; defaults to `CODEX_ACCESS_TOKEN`. */
  apiKeyEnv?: string
  /** Absolute Codex CLI session-file path; omission uses `$CODEX_HOME/auth.json` or `~/.codex/auth.json`. */
  authPath?: string
  /** Endpoint base; falls back to $CODEX_BASE_URL, then the ChatGPT Codex backend. */
  baseURL?: string
  /**
   * Optional Codex-backend `originator` header. Omission sends none.
   * The harness `User-Agent` from `attributionHeaders()` is always sent.
   */
  originator?: string
  /** Default reasoning effort (default `medium`); `off` omits the wire field. */
  reasoningEffort?: 'off' | 'low' | 'medium' | 'high'
  /** Default per-request output cap (default 32,000); a model's own cap and explicit request values win. */
  maxTokens?: number
  /** Positive context capacity used when the selected model has no exact value (default 200,000). */
  defaultContextWindow?: number
  /** Advisory models shown by discovery consumers; defaults to GPT-5.2 and GPT-5.1 Codex. */
  models?: CodexCatalogModel[]
  /** Maximum provider idle time while one stream read is outstanding (default five minutes). */
  streamIdleTimeoutMs?: number
  /** Provider-owned model-request retry policy; omission uses normal defaults. */
  retryPolicy?: RetryPolicyConfig
}

const catalogModel: z<CodexCatalogModel> = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
})

export const Config: z<Config> = z.object({
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  authPath: z.string(),
  baseURL: z.string(),
  originator: z.string(),
  reasoningEffort: z.union(['off', 'low', 'medium', 'high']),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_TOKENS),
  defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW),
  models: z.array(catalogModel).default(DEFAULT_MODELS),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  retryPolicy: RetryPolicySchema,
})

/** Public ChatGPT Codex backend; override with $CODEX_BASE_URL or Config.baseURL. */
export const PUBLIC_BASE_URL = 'https://chatgpt.com/backend-api/codex'

/** One resolution's complete request facts. */
export type ResolvedCodexOptions = CodexConnectionOptions

/** Resolve, validate, and detach the advisory model catalog. */
function resolveModels(models: readonly CodexCatalogModel[] | undefined): CodexCatalogModel[] {
  const seen = new Set<string>()
  return (models ?? DEFAULT_MODELS).map((model) => {
    if (model.id.length === 0) throw new Error('llm-codex: catalog model ids must be non-empty')
    if (model.name !== undefined && model.name.length === 0) {
      throw new Error(`llm-codex: catalog model "${model.id}" has an empty name`)
    }
    if (model.contextWindow !== undefined
      && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new Error(
        `llm-codex: catalog model "${model.id}" contextWindow must be a positive integer`,
      )
    }
    if (model.maxTokens !== undefined
      && (!Number.isInteger(model.maxTokens) || model.maxTokens <= 0)) {
      throw new Error(
        `llm-codex: catalog model "${model.id}" maxTokens must be a positive integer`,
      )
    }
    if (seen.has(model.id)) throw new Error(`llm-codex: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.description === undefined ? {} : { description: model.description },
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    }
  })
}

/**
 * The one explicit resolve step from raw config to validated connection
 * facts. Programmatic construction may bypass Schemastery normalization, so
 * every default and bound is re-judged here.
 * @param config - raw plugin config or resolved settings snapshot.
 * @param environment - this run's environment layers, or `undefined` outside the product CLI.
 * @returns validated connection facts plus the credential reference and session-file path.
 */
export function resolveAdapterOptions(config: Config, environment?: LaunchEnvironmentSnapshot): ResolvedCodexOptions {
  if (config.defaultContextWindow !== undefined
    && (!Number.isInteger(config.defaultContextWindow) || config.defaultContextWindow <= 0)) {
    throw new Error('llm-codex: defaultContextWindow must be a positive integer')
  }
  if (config.maxTokens !== undefined
    && (!Number.isSafeInteger(config.maxTokens) || config.maxTokens <= 0)) {
    throw new Error('llm-codex: maxTokens must be a positive safe integer')
  }
  const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (!Number.isFinite(streamIdleTimeoutMs)
    || streamIdleTimeoutMs <= 0
    || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `llm-codex: streamIdleTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  const authPath = config.authPath
    ?? defaultCodexAuthPath(environment?.get(CODEX_HOME_ENV)?.value)
  if (authPath.length === 0) throw new Error('llm-codex: authPath must be non-empty')
  return {
    apiKeyEnv: credentialRef(config.apiKeyEnv ?? DEFAULT_API_KEY_ENV),
    authPath,
    baseURL: config.baseURL
      ?? environment?.get(BASE_URL_ENV)?.value
      ?? PUBLIC_BASE_URL,
    ...config.originator !== undefined && config.originator.length > 0
      ? { originator: config.originator }
      : {},
    defaults: {
      reasoningEffort: config.reasoningEffort,
    },
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    defaultContextWindow: config.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    models: resolveModels(config.models),
    streamIdleTimeoutMs,
    retryPolicy: resolveRetryPolicy(config.retryPolicy, 'llm-codex: retryPolicy'),
  }
}

/**
 * Register the Codex adapter, its Models-directory entry, and the `llm-codex` settings section.
 * @param ctx - Cordis context carrying `ctx.llm`.
 * @param config - entry config; a live settings section overlays it per request.
 */
export function apply(ctx: Context, config: Config): void {
  let current: () => Config = () => config
  let lastRaw: Config | undefined
  let lastGood: ResolvedCodexOptions | undefined
  const options = (): ResolvedCodexOptions => {
    const raw = current()
    if (raw === lastRaw && lastGood !== undefined) return lastGood
    try {
      const next = resolveAdapterOptions(raw, launchEnvironmentOf(ctx))
      lastRaw = raw
      lastGood = next
      return next
    } catch (error) {
      if (lastGood === undefined) throw error
      lastRaw = raw
      ctx.logger.error('llm-codex: keeping the last good configuration after an invalid settings section')
      ctx.logger.error(error)
      return lastGood
    }
  }
  options()

  const resolveApiKey = async (connection: ResolvedCodexOptions): Promise<string> => {
    const ref = connection.apiKeyEnv
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const hit = await credentials.resolve(ref)
      if (hit !== undefined) return assertUsableApiKey(hit.value, 'llm-codex', ref)
    } else {
      const ambient = launchEnvironmentOf(ctx).get(ref)
      if (ambient !== undefined && ambient.value.length > 0) {
        return assertUsableApiKey(ambient.value, 'llm-codex', ref)
      }
    }
    return resolveCodexAccessToken({ authPath: connection.authPath })
  }

  const adapter = new CodexAdapter({ options, resolveApiKey })
  ctx.llm.registerConfigurableProviders([
    { provider: PROVIDER, displayName: 'OpenAI Codex', settingsNs: NS, settingsPath: [] },
  ])
  const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
  let registeredPolicy = options().retryPolicy
  const ensureRegistrationFacts = (): void => {
    const policy = options().retryPolicy
    if (deepEqualJson(policy, registeredPolicy)) return
    registration.replace([PROVIDER])
    registeredPolicy = policy
  }

  installSettingsSection(ctx, NS, Config, config, {
    setSource: (source) => {
      current = source
    },
    onChange: ensureRegistrationFacts,
  })
}
