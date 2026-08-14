# `@deepseek-ai/dsh-codex`

English | [中文](README.zh.md)

Installable Codex bundle. [`cordis.patch.yml`](cordis.patch.yml) inserts [`dsh-llm-codex`](../../llm/llm-codex/README.md) into a profile that already has `dsh-base`, so the Models directory gains the `openai-codex` route without changing the DeepSeek default.

This is the package `dsh plugin` installs:

```sh
dsh plugin --profile web add @deepseek-ai/dsh-codex
```

Login stays with the official Codex CLI: run `codex login` so it writes `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`). The adapter refreshes that file in place. Do not also configure `llm-pi-ai.providers.openai-codex` on the same profile.

## Model Experience

Indirectly, through the inserted Codex adapter this patch mounts on `ctx.llm`.

#### KV Cache effect

None directly; the inserted adapter owns request prefix and cache reporting.

## Known Limitations and Deferred Work

- **Not a shipped profile template** — install it onto `web` or `headless` with `dsh plugin add`; there is no `dsh --profile codex` template.
- **ChatGPT Codex may require a first-party `originator`** — set `llm-codex.originator` in settings if the backend rejects the harness `User-Agent`. The adapter never replaces that `User-Agent`.
