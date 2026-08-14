import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  accessTokenIsExpiring,
  chatgptAccountId,
  decodeJwtPayload,
  defaultCodexAuthPath,
  resolveCodexAccessToken,
} from '../src/oauth.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

function jwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

const homes: string[] = []

afterEach(async () => {
  await closeMockServers()
  await Promise.all(homes.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function authFile(
  tokens: { access_token: string; refresh_token: string; id_token?: string },
  extra: Record<string, unknown> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-auth-'))
  homes.push(dir)
  const path = join(dir, 'auth.json')
  await writeFile(path, JSON.stringify({ tokens, ...extra }), 'utf8')
  return path
}

describe('defaultCodexAuthPath', () => {
  it('uses CODEX_HOME when supplied', () => {
    expect(defaultCodexAuthPath('/tmp/codex-home')).toBe(join('/tmp/codex-home', 'auth.json'))
  })

  it('falls back to ~/.codex/auth.json', () => {
    expect(defaultCodexAuthPath()).toMatch(/[\\/]\.codex[\\/]auth\.json$/)
    expect(defaultCodexAuthPath('')).toMatch(/[\\/]\.codex[\\/]auth\.json$/)
  })
})

describe('decodeJwtPayload', () => {
  it('returns undefined for a non-JWT', () => {
    expect(decodeJwtPayload('not-a-jwt')).toBeUndefined()
  })

  it('returns undefined for invalid payload JSON', () => {
    expect(decodeJwtPayload('a.%%% .c'.replace(' ', ''))).toBeUndefined()
  })

  it('returns undefined for a non-object payload', () => {
    const body = Buffer.from('null').toString('base64url')
    expect(decodeJwtPayload(`a.${body}.c`)).toBeUndefined()
  })

  it('decodes a payload object', () => {
    expect(decodeJwtPayload(jwt({ exp: 10 }))).toEqual({ exp: 10 })
  })
})

describe('accessTokenIsExpiring', () => {
  it('treats a token without exp as not expiring', () => {
    expect(accessTokenIsExpiring(jwt({ sub: 'x' }), 120, 1_000_000)).toBe(false)
    expect(accessTokenIsExpiring('opaque', 120, 1_000_000)).toBe(false)
  })

  it('refreshes at or before now plus skew', () => {
    expect(accessTokenIsExpiring(jwt({ exp: 100 }), 10, 90_000)).toBe(true)
    expect(accessTokenIsExpiring(jwt({ exp: 200 }), 10, 90_000)).toBe(false)
  })
})

describe('chatgptAccountId', () => {
  it('reads a top-level claim', () => {
    expect(chatgptAccountId(jwt({ chatgpt_account_id: 'acct-1' }))).toBe('acct-1')
  })

  it('reads the nested OpenAI auth claim', () => {
    expect(chatgptAccountId(jwt({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-2' },
    }))).toBe('acct-2')
  })

  it('returns undefined when absent', () => {
    expect(chatgptAccountId(jwt({}))).toBeUndefined()
    expect(chatgptAccountId('opaque')).toBeUndefined()
    expect(chatgptAccountId(jwt({
      'https://api.openai.com/auth': { other: true },
    }))).toBeUndefined()
    expect(chatgptAccountId(jwt({
      'https://api.openai.com/auth': 'nope',
    }))).toBeUndefined()
    expect(chatgptAccountId(jwt({ chatgpt_account_id: '' }))).toBeUndefined()
  })
})

describe('resolveCodexAccessToken', () => {
  it('throws MISSING_CREDENTIAL when the session file is absent', async () => {
    await expect(resolveCodexAccessToken({ authPath: join(tmpdir(), 'missing-codex-auth.json') }))
      .rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
  })

  it('throws INVALID_CREDENTIAL for unreadable or malformed files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-bad-'))
    homes.push(dir)
    const blocked = join(dir, 'blocked.json')
    await mkdir(blocked)
    await expect(resolveCodexAccessToken({ authPath: blocked }))
      .rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })

    const junk = join(dir, 'junk.json')
    await writeFile(junk, '{', 'utf8')
    await expect(resolveCodexAccessToken({ authPath: junk }))
      .rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })

    const scalar = join(dir, 'scalar.json')
    await writeFile(scalar, '[]', 'utf8')
    await expect(resolveCodexAccessToken({ authPath: scalar }))
      .rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })
  })

  it('throws MISSING_CREDENTIAL when tokens are incomplete', async () => {
    const path = await authFile({ access_token: 'only-access', refresh_token: '' })
    await expect(resolveCodexAccessToken({ authPath: path }))
      .rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-empty-tokens-'))
    homes.push(dir)
    const bare = join(dir, 'auth.json')
    await writeFile(bare, JSON.stringify({ tokens: { refresh_token: 'r' } }), 'utf8')
    await expect(resolveCodexAccessToken({ authPath: bare }))
      .rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    const noTokens = join(dir, 'none.json')
    await writeFile(noTokens, JSON.stringify({}), 'utf8')
    await expect(resolveCodexAccessToken({ authPath: noTokens }))
      .rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
  })

  it('returns a still-valid access token without refreshing', async () => {
    const token = jwt({ exp: 9_999_999_999 })
    const path = await authFile({ access_token: token, refresh_token: 'refresh' })
    await expect(resolveCodexAccessToken({
      authPath: path,
      now: () => 1_000,
      fetch: () => { throw new Error('must not refresh') },
    })).resolves.toBe(token)
  })

  it('refreshes under lock and writes both tokens back', async () => {
    const expired = jwt({ exp: 1 })
    const path = await authFile(
      { access_token: expired, refresh_token: 'old-refresh', id_token: 'keep-me' },
      { extra: 'preserve' },
    )
    const server = await mockServer([{
      kind: 'json',
      body: { access_token: jwt({ exp: 9_999_999_999 }), refresh_token: 'new-refresh' },
    }])
    const next = await resolveCodexAccessToken({
      authPath: path,
      tokenUrl: server.url,
      now: () => 10_000,
      skewSeconds: 120,
    })
    expect(next).toContain('.')
    const written = JSON.parse(await readFile(path, 'utf8')) as {
      tokens: { access_token: string; refresh_token: string; id_token: string }
      extra: string
      last_refresh: string
    }
    expect(written.tokens.refresh_token).toBe('new-refresh')
    expect(written.tokens.id_token).toBe('keep-me')
    expect(written.extra).toBe('preserve')
    expect(written.last_refresh).toBe(new Date(10_000).toISOString())
    expect(server.requests[0]).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'old-refresh',
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
    })
  })

  it('keeps the previous refresh token when the endpoint omits a new one', async () => {
    const expired = jwt({ exp: 1 })
    const path = await authFile({ access_token: expired, refresh_token: 'keep-refresh' })
    const server = await mockServer([{
      kind: 'json',
      body: { access_token: jwt({ exp: 9_999_999_999 }) },
    }])
    await resolveCodexAccessToken({
      authPath: path,
      tokenUrl: server.url,
      now: () => 10_000,
    })
    const written = JSON.parse(await readFile(path, 'utf8')) as { tokens: { refresh_token: string } }
    expect(written.tokens.refresh_token).toBe('keep-refresh')
  })

  it('returns the re-read token when it is no longer expiring under the writer lock', async () => {
    const token = jwt({ exp: 50 })
    const path = await authFile({ access_token: token, refresh_token: 'r' })
    let calls = 0
    await expect(resolveCodexAccessToken({
      authPath: path,
      skewSeconds: 0,
      now: () => {
        calls += 1
        return calls === 1 ? 60_000 : 40_000
      },
      fetch: () => { throw new Error('must not refresh after a fresh lock re-read') },
    })).resolves.toBe(token)
  })

  it('maps refresh transport and HTTP failures', async () => {
    const expired = jwt({ exp: 1 })
    const path = await authFile({ access_token: expired, refresh_token: 'r' })
    await expect(resolveCodexAccessToken({
      authPath: path,
      tokenUrl: 'http://127.0.0.1:1',
      now: () => 10_000,
    })).rejects.toMatchObject({ code: 'TRANSPORT' })

    const reused = await authFile({ access_token: expired, refresh_token: 'r' })
    const server = await mockServer([{
      kind: 'json',
      status: 400,
      body: { error: 'refresh_token_reused', error_description: 'already used' },
    }])
    await expect(resolveCodexAccessToken({
      authPath: reused,
      tokenUrl: server.url,
      now: () => 10_000,
    })).rejects.toBeInstanceOf(LlmError)

    const grant = await authFile({ access_token: expired, refresh_token: 'r' })
    const grantServer = await mockServer([{
      kind: 'json',
      status: 400,
      body: { error: 'invalid_grant', message: 'bad grant' },
    }])
    await expect(resolveCodexAccessToken({
      authPath: grant,
      tokenUrl: grantServer.url,
      now: () => 10_000,
    })).rejects.toMatchObject({ code: 'AUTH' })

    const empty = await authFile({ access_token: expired, refresh_token: 'r' })
    const emptyServer = await mockServer([{ kind: 'json', status: 200, body: {} }])
    await expect(resolveCodexAccessToken({
      authPath: empty,
      tokenUrl: emptyServer.url,
      now: () => 10_000,
    })).rejects.toMatchObject({ code: 'AUTH' })

    const bare = await authFile({ access_token: expired, refresh_token: 'r' })
    const bareServer = await mockServer([{ kind: 'http-error', status: 503, body: 'nope' }])
    await expect(resolveCodexAccessToken({
      authPath: bare,
      tokenUrl: bareServer.url,
      now: () => 10_000,
    })).rejects.toMatchObject({ code: 'AUTH' })
  })
})
