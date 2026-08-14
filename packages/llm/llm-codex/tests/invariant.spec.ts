import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as Companion from '../src/invariant.ts'

describe('llm-codex invariant companion', () => {
  it('registers an empty companion', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    await ctx.plugin(Companion)
    expect(Companion.name).toBe('llm-codex-invariant')
    expect('default' in Companion).toBe(false)
  })
})
