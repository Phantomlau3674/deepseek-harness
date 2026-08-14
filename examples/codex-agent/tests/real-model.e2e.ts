import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const binScript = fileURLToPath(new URL('./fixtures/codex-driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('../cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))

const authPath = process.env.CODEX_HOME
  ? join(process.env.CODEX_HOME, 'auth.json')
  : join(homedir(), '.codex', 'auth.json')

const hasOverride = Boolean(process.env.CODEX_ACCESS_TOKEN)
const hasSession = await access(authPath).then(() => true, () => false)

describe.skipIf(!hasOverride && !hasSession)('codex-agent with real Codex auth', () => {
  it('boots the real Loader tree against a live Codex session file or override', async () => {
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'codex-agent-live',
      tempDirPrefix: 'codex-agent-live-',
      binScript,
      libBinScript: binScript,
      configPath,
      binArgs: [configPath],
      tsconfigPath,
    })
    expect(stderr).toBe('')
    const report = JSON.parse(stdout.trim()) as { providers: { id: string }[] }
    expect(report.providers.map(provider => provider.id)).toContain('openai-codex')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
