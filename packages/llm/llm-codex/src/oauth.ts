/**
 * Codex CLI session-file credential policy. The plugin owns this resolve
 * step; the adapter never reads a path. Login stays with the official
 * `codex login` writer. This module refreshes and writes back
 * `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) so Codex CLI and
 * VS Code keep one refresh-token owner.
 *
 * @module dsh-llm-codex/oauth
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** Public Codex CLI OAuth client id. A protocol constant, not a Config field. */
export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
/** Official token endpoint used by Codex CLI. */
export const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token'
/** Refresh this many seconds before JWT `exp`. */
export const CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS = 120
/** Owner-only mode for the Codex session file. */
const AUTH_FILE_MODE = 0o600
/** Owner-only mode for `$CODEX_HOME` when this write creates it. */
const AUTH_DIR_MODE = 0o700

/** On-disk Codex CLI session file. Unknown sibling fields are preserved on write-back. */
export interface CodexAuthFile {
  tokens?: {
    access_token?: string
    refresh_token?: string
    id_token?: string
  }
  last_refresh?: string
  [key: string]: unknown
}

/** Injectable resolve facts for one access-token lookup. */
export interface ResolveCodexAccessTokenOptions {
  /** Absolute path of the Codex CLI session file. */
  authPath: string
  /** Token endpoint; tests substitute a mock. Omission uses {@link CODEX_OAUTH_TOKEN_URL}. */
  tokenUrl?: string
  /** Refresh skew in seconds; omission uses {@link CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS}. */
  skewSeconds?: number
  /** Clock used for JWT expiry; tests supply a fixed sample. */
  now?: () => number
  /** Fetch used for the refresh POST; tests substitute a mock. */
  fetch?: typeof globalThis.fetch
}

/**
 * Default Codex CLI session-file path: `$CODEX_HOME/auth.json`, else `~/.codex/auth.json`.
 * @param codexHome - optional `$CODEX_HOME` value from a trusted environment layer.
 * @returns the absolute session-file path.
 */
export function defaultCodexAuthPath(codexHome?: string): string {
  const home = codexHome !== undefined && codexHome.length > 0 ? codexHome : join(homedir(), '.codex')
  return join(home, 'auth.json')
}

/**
 * Decode the JWT payload without verifying the signature. Codex access tokens
 * are bearer JWTs; expiry is the only claim this resolver reads.
 * @param token - compact JWT.
 * @returns the payload object, or `undefined` when the token is not a JWT.
 */
export function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  const payload = parts[1]
  if (payload === undefined) return undefined
  try {
    const json = Buffer.from(payload, 'base64url').toString('utf8')
    const parsed: unknown = JSON.parse(json)
    return typeof parsed === 'object' && parsed !== null
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a Codex access token should be refreshed.
 * A token without a numeric `exp` is treated as not expiring.
 * @param token - compact JWT access token.
 * @param skewSeconds - refresh this many seconds before `exp`.
 * @param nowMs - sample clock in milliseconds.
 * @returns true when `exp` is at or before now plus the skew.
 */
export function accessTokenIsExpiring(token: string, skewSeconds: number, nowMs: number): boolean {
  const exp = decodeJwtPayload(token)?.exp
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return false
  return exp <= (nowMs / 1000) + Math.max(0, skewSeconds)
}

/**
 * Read the ChatGPT account id from a Codex access token, when the JWT carries one.
 * @param token - compact JWT access token.
 * @returns the account id, or `undefined` when the claim is absent.
 */
export function chatgptAccountId(token: string): string | undefined {
  const payload = decodeJwtPayload(token)
  if (payload === undefined) return undefined
  const direct = payload.chatgpt_account_id
  if (typeof direct === 'string' && direct.length > 0) return direct
  const auth = payload['https://api.openai.com/auth']
  if (typeof auth === 'object' && auth !== null) {
    const nested = (auth as { chatgpt_account_id?: unknown }).chatgpt_account_id
    if (typeof nested === 'string' && nested.length > 0) return nested
  }
  return undefined
}

async function readAuthFile(authPath: string): Promise<CodexAuthFile> {
  let raw: string
  try {
    raw = await readFile(authPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LlmError(
        `llm-codex: no Codex session file at ${authPath}; run \`codex login\` `
        + '(the official Codex CLI writes this file), or store CODEX_ACCESS_TOKEN '
        + 'through the credentials service',
        'MISSING_CREDENTIAL',
      )
    }
    throw new LlmError(
      `llm-codex: cannot read Codex session file at ${authPath}`,
      'INVALID_CREDENTIAL',
      { cause: error },
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new LlmError(
      `llm-codex: Codex session file at ${authPath} is not JSON; run \`codex login\``,
      'INVALID_CREDENTIAL',
      { cause: error },
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new LlmError(
      `llm-codex: Codex session file at ${authPath} is not an object; run \`codex login\``,
      'INVALID_CREDENTIAL',
    )
  }
  return parsed as CodexAuthFile
}

function tokensOf(file: CodexAuthFile): { access: string; refresh: string } {
  const access = file.tokens?.access_token?.trim() ?? ''
  const refresh = file.tokens?.refresh_token?.trim() ?? ''
  if (access.length === 0 || refresh.length === 0) {
    throw new LlmError(
      'llm-codex: Codex session file is missing access_token or refresh_token; run `codex login`',
      'MISSING_CREDENTIAL',
    )
  }
  return { access, refresh }
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  error?: string
  error_description?: string
  message?: string
}

async function refreshTokens(
  refreshToken: string,
  tokenUrl: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ access: string; refresh: string }> {
  let response: Response
  try {
    response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CODEX_OAUTH_CLIENT_ID,
      }),
    })
  } catch (error) {
    throw new LlmError('llm-codex: Codex token refresh failed', 'TRANSPORT', { cause: error })
  }
  let body: TokenResponse = {}
  try {
    body = await response.json() as TokenResponse
  } catch {
    // Status still identifies the failure.
  }
  if (!response.ok) {
    const code = typeof body.error === 'string' && body.error.length > 0 ? body.error : 'AUTH'
    const detail = body.error_description ?? body.message
    const reused = code === 'refresh_token_reused'
    throw new LlmError(
      reused
        ? 'llm-codex: Codex refresh token was already consumed by another client '
          + '(Codex CLI or VS Code); run `codex login` and retry'
        : detail !== undefined && detail.length > 0
          ? `llm-codex: Codex token refresh failed: ${detail}`
          : `llm-codex: Codex token refresh failed with HTTP ${response.status}`,
      'AUTH',
      { status: response.status },
    )
  }
  const access = body.access_token?.trim() ?? ''
  if (access.length === 0) {
    throw new LlmError('llm-codex: Codex token refresh returned no access_token', 'AUTH')
  }
  const refresh = body.refresh_token?.trim() ?? refreshToken
  return { access, refresh }
}

/**
 * Resolve a usable Codex access token from the official CLI session file,
 * refreshing and writing back under a writer lock when the JWT is near expiry.
 * Refresh tokens are single-use: the new pair must land in the same file
 * Codex CLI and VS Code read, or those clients hit `refresh_token_reused`.
 * @param options - session-file path and optional test seams.
 * @returns a bearer access token.
 */
export async function resolveCodexAccessToken(
  options: ResolveCodexAccessTokenOptions,
): Promise<string> {
  const tokenUrl = options.tokenUrl ?? CODEX_OAUTH_TOKEN_URL
  const skew = options.skewSeconds ?? CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS
  const now = options.now ?? Date.now
  const fetchImpl = options.fetch ?? globalThis.fetch
  const first = await readAuthFile(options.authPath)
  const firstTokens = tokensOf(first)
  if (!accessTokenIsExpiring(firstTokens.access, skew, now())) {
    return firstTokens.access
  }
  return withFileLock(options.authPath, async () => {
    const current = await readAuthFile(options.authPath)
    const currentTokens = tokensOf(current)
    if (!accessTokenIsExpiring(currentTokens.access, skew, now())) {
      return currentTokens.access
    }
    const next = await refreshTokens(currentTokens.refresh, tokenUrl, fetchImpl)
    const written: CodexAuthFile = {
      ...current,
      tokens: {
        ...current.tokens,
        access_token: next.access,
        refresh_token: next.refresh,
      },
      last_refresh: new Date(now()).toISOString(),
    }
    await writeFileAtomic(options.authPath, `${JSON.stringify(written, null, 2)}\n`, {
      mode: AUTH_FILE_MODE,
      dirMode: AUTH_DIR_MODE,
    })
    return next.access
  })
}
