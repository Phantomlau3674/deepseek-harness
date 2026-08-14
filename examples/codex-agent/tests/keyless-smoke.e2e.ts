import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const binScript = fileURLToPath(new URL('./fixtures/codex-driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('../cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))

describe('codex-agent keyless smoke', () => {
  it('boots the real Loader tree and registers openai-codex', async () => {
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'codex-agent',
      tempDirPrefix: 'codex-agent-smoke-',
      binScript,
      libBinScript: binScript,
      configPath,
      binArgs: [configPath],
      tsconfigPath,
    })
    expect(stderr).toBe('')
    const report = JSON.parse(stdout.trim()) as {
      defaultExport: boolean
      providers: { id: string; name: string }[]
      configurable: { provider: string; displayName: string }[]
    }
    expect(report.defaultExport).toBe(false)
    expect(report.providers).toEqual([{ id: 'openai-codex', name: 'OpenAI Codex' }])
    expect(report.configurable).toEqual([
      expect.objectContaining({ provider: 'openai-codex', displayName: 'OpenAI Codex' }),
    ])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
