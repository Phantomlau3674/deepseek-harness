#!/usr/bin/env node
/** Keyless Loader driver: boot llm-codex and print the registered route. */

import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-codex'

const NAME = 'codex-driver'
const configPath = process.argv[2]
if (configPath === undefined) throw new Error(`${NAME}: expected <config-path>`)

const ctx = new Context()
ctx.baseUrl = `${pathToFileURL(dirname(configPath)).href}/`
await ctx.plugin(Loader)
ctx.loader.builtins.include = Include
await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
await ctx.loader.await()

const providers = ctx.llm.listProviders()
const configurable = ctx.llm.listConfigurableProviders()
process.stdout.write(`${JSON.stringify({
  defaultExport: 'default' in (await import('@deepseek-ai/dsh-llm-codex')),
  providers,
  configurable,
})}\n`)
await ctx.fiber.dispose()
