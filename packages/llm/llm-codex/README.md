# @deepseek-ai/dsh-llm-codex

English | [中文](README.zh.md)

OpenAI Codex Responses adapter for the harness LLM seam: direct `fetch` + SSE (framed by `eventsource-parser`) translating `POST {baseURL}/responses` into the `StreamChunk` protocol.

The plugin owns the `openai-codex` provider route. Login is the official Codex CLI: `codex login` writes `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`). This package refreshes that file in place and never implements a second device-code client. Do not also configure `llm-pi-ai.providers.openai-codex` on the same composition — pi-ai withholds that OAuth-only catalog route and cannot refresh it.

The installable distribution unit is [`@deepseek-ai/dsh-codex`](../../bundle/codex/README.md): `dsh plugin --profile web add @deepseek-ai/dsh-codex`.

The package root exposes the Cordis plugin contract and `CodexAdapter`; wire serialization, SSE parsing, OAuth resolve, and chunk translation helpers are not part of that root contract.

## Config

```yaml
- id: llm-codex
  name: '@deepseek-ai/dsh-llm-codex'
  config:
    apiKeyEnv: CODEX_ACCESS_TOKEN  # optional override; resolved per request via ctx.credentials, then the environment
    authPath: /path/to/auth.json   # optional; $CODEX_HOME/auth.json then ~/.codex/auth.json
    baseURL: https://chatgpt.com/backend-api/codex # optional; $CODEX_BASE_URL then this default
    originator: deepseek-harness   # optional extra header; the harness User-Agent is always sent
    reasoningEffort: medium        # optional; off | low | medium | high — omitted ⇒ medium
    maxTokens: 32000               # optional positive per-request output cap; this is the default
    streamIdleTimeoutMs: 300000    # optional; positive finite Node timer delay; five-minute default
    defaultContextWindow: 200000   # optional positive-integer fallback; this is the default
    models:                        # optional; defaults to GPT-5.2 and GPT-5.1 Codex
      - id: gpt-5.2-codex
        name: GPT-5.2 Codex
```

The plugin registers the single provider route `openai-codex`. A request selects it with `provider: openai-codex`; its `model` is passed through as the wire `model` string. Catalog entries are advisory. Registering another adapter for `openai-codex` throws `LlmError('DUPLICATE_ADAPTER')`.

`reasoningEffort` selects the deployment default and falls back to `medium` when omitted. Adapter-owned `off` omits the wire `reasoning` field. A request with `GenerateOptions.purpose: 'session-title'` also forces `off`. An unsupported value fails with `UNSUPPORTED_REASONING_EFFORT` before network I/O. A `stop` list fails with `UNSUPPORTED`.

## Dynamic configuration (settings + credentials)

Connection facts are not frozen at load. `resolveAdapterOptions` is the one explicit resolve step, and the adapter re-reads them through a thunk once per operation.

- **`ctx.settings`** — namespace `llm-codex`, same `Config` schema, `cordis.yml` entry as the composition `base`.
- **`ctx.credentials`** — optional override through `apiKeyEnv` (`CODEX_ACCESS_TOKEN`). A stored value is a static bearer token and is not refreshed here.
- **Codex CLI session file** — when the credential reference is empty, the plugin resolve step reads `authPath`, refreshes a near-expiry JWT against `https://auth.openai.com/oauth/token` with the public Codex CLI client id, and writes both tokens back under `dsh-atomic-write` so Codex CLI and VS Code keep one refresh-token owner.

A request with no override and no session file fails with `MISSING_CREDENTIAL` naming `codex login`. The route stays registered.

## App attribution

Every request carries the shared attribution header from dsh-llm's `attributionHeaders()`. An optional Config `originator` is a Codex-backend header, not a replacement for `User-Agent`. OpenRouter app-attribution headers are not sent.

## Wire-format notes

- Streaming only; `store: false`. System text becomes top-level `instructions`. Tool schemas use the Responses `{type:function,name,parameters}` form.
- `usage` and `finish` are deferred to `[DONE]`.
- Tool-call `arguments` remain raw JSON strings.

## Errors

Non-2xx responses throw `LlmError` with stable codes: `AUTH` (401/403), `QUOTA`, `RATE_LIMIT`, `CONTEXT_WINDOW_EXCEEDED`, `INVALID_REQUEST`, `SERVER`, `HTTP_<status>` otherwise. Refresh failures that report `refresh_token_reused` or `invalid_grant` are `AUTH` and tell the user to run `codex login`. Protocol violations throw `STREAM_CLOSED` or `MALFORMED_RESPONSE`.

## Model Experience

### Codex request

#### What the model sees

The selected Codex model receives the harness system prompt as Responses `instructions`, message history as input items, and tool schemas without adapter-authored prompt prose. Prior tool calls replay as `function_call` / `function_call_output` items.

#### Token effect

Provider tokenization governs exact input. Reasoning passback is omitted because this adapter does not store Codex encrypted reasoning.

#### KV Cache effect

An unchanged assembled prefix is eligible for provider cache reuse, which this adapter reports in usage when the wire includes cached input tokens. A model-route change or any upstream prompt, schema, prefix, or history change may prevent reuse from the first changed token.

### Codex response

#### What the model sees

Reasoning, text, and raw-string tool arguments are translated into harness chunks for the loop to log and assemble.

#### Token effect

Generated tokens follow the request's logged reasoning effort and `maxTokens`; only loop-retained blocks affect later input.

#### KV Cache effect

Loop-retained response blocks append to the next request and preserve its earlier reusable prefix; dropped blocks have no later cache effect. Changing the provider or model selects a different cache domain.

## Known Limitations and Deferred Work

- **Login is not implemented here** — run official `codex login`. A cloned device-code client would be a second OAuth product.
- **ChatGPT Codex may require a first-party `originator`** — the adapter always sends the harness `User-Agent` and only adds `originator` when Config sets it. Impersonating `codex_cli_rs` is not the default.
- **`stop` sequences are unsupported** — the Responses route has no stop field; the adapter throws `UNSUPPORTED`.
- **A settings `models` list replaces the composition list wholesale** — settings-layer merging is per-field, and arrays are one field.
- **Requests use raw `fetch`, not `@cordisjs/plugin-http`** — no shared proxy/interception configuration.
- **Do not configure pi-ai `openai-codex` beside this route** — both would claim the same provider key.
