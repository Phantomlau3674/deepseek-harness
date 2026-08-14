# Agent Note: Codex OAuth as an official LLM adapter bundle

Status: implemented

English | [中文](2026-08-14-codex-oauth-adapter.zh.md)

## Problem

Users who already ran official `codex login` have a working ChatGPT Codex session in `~/.codex/auth.json`. The harness LLM seam can already host a third adapter, but `dsh-llm-pi-ai` withholds `openai-codex` because it builds `Models` with no credential store and no refresh. `dsh-credentials` is POSIX env-shaped and returns a static string. Putting OAuth file I/O inside `stream()` would break the adapter cookbook: secrets are cordis-native, and the adapter is transport-only.

A cloned device-code login would be a second OAuth product beside Codex CLI and VS Code. Those clients share one refresh token; a second writer causes `refresh_token_reused`.

## Decision

`@deepseek-ai/dsh-llm-codex` is a third adapter twin: direct `fetch` + SSE against `POST {baseURL}/responses`, registered on `ctx.llm` as `openai-codex`. It follows the same plugin contract as `dsh-llm-deepseek`: `name` / `inject` / `Config` / `apply`, no default export, `resolveAdapterOptions` as the one explicit resolve step, settings namespace `llm-codex`, and `attributionHeaders()` on every request.

The plugin owns credential policy. `resolveApiKey` tries `ctx.credentials` / the launch environment for `CODEX_ACCESS_TOKEN` first. When that reference is empty, `oauth.ts` reads the official Codex CLI session file, refreshes a near-expiry JWT against `https://auth.openai.com/oauth/token` with client id `app_EMoamEEZ73f0CkXaXp7hrann`, and writes both tokens back through `dsh-atomic-write` under a writer lock. Login remains `codex login`.

`@deepseek-ai/dsh-codex` is the installable bundle. Users add it with `dsh plugin --profile web add @deepseek-ai/dsh-codex`. It is not a `dsh-base` row and not a shipped profile template, so the DeepSeek default model does not change.

`originator` is an optional Config header. The adapter never replaces the harness `User-Agent`. Stop sequences throw `UNSUPPORTED`. Images throw `UNSUPPORTED_CONTENT`.

## Alternatives considered

**Extend `dsh-llm-pi-ai` with OAuth.** Rejected. That package's documented design is a library-backed catalog with no credential store and no login. Stuffing Codex refresh there would break its Known Limitation and mix two adapter internals.

**A second `ctx.credentials` provider for OAuth.** Rejected. The credentials Service Definition is one service; a second `CredentialProvider` cannot also be `ctx.credentials`. Widening that seam is a separate decision.

**Clone Codex device-code login into dsh.** Rejected. Official `codex login` already writes the shared session file. A second client would race refresh tokens.

**Wire the adapter into `dsh-base`.** Rejected for this change. Codex is opt-in and marketplace-installable. Putting it in base would load the route for every profile that does not want it.

**Impersonate `codex_cli_rs` as the default `User-Agent`.** Rejected. Mandatory app attribution requires the harness identity. Deployments that need a Codex-backend `originator` set it in Config.

## Consequences

A profile that installs the bundle can select `openai-codex` after `codex login` without a DeepSeek key. ChatGPT Codex may still reject honest attribution; that stays a Config/Known Limitation, not a hidden spoof. Refresh write-back keeps Codex CLI and VS Code in sync, and a reused refresh token fails closed with `AUTH`.
