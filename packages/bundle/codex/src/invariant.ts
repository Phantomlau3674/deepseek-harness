/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-codex`.
 * @module @deepseek-ai/dsh-codex/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-codex'

/** Cordis companion plugin name. */
export const name = 'codex-bundle-invariant'
/** Service required before the companion can register. */
export const inject = ['invariants']

/**
 * No runtime invariant: the package is a static patch-list carrier (a YAML
 * document that inserts the Codex adapter owned by another package); it mounts
 * no service, emits no events, and owns no mutable relation to check.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
