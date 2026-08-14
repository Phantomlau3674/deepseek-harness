# @deepseek-ai/dsh-llm-codex

[English](README.md) | 中文

harness LLM（大语言模型）seam 的 OpenAI Codex Responses 适配器：直接 `fetch` + SSE（由 `eventsource-parser` 分帧），将 `POST {baseURL}/responses` 转换为 `StreamChunk` 协议。

本插件拥有 `openai-codex` 提供方路由。登录走官方 Codex CLI：`codex login` 写入 `~/.codex/auth.json`（或 `$CODEX_HOME/auth.json`）。本包就地刷新该文件，绝不实现第二套 device-code 客户端。不要在同一组合上再配置 `llm-pi-ai.providers.openai-codex`——pi-ai 会扣下这条仅 OAuth 的 catalog 路由，且无法刷新它。

可安装的发行单元是 [`@deepseek-ai/dsh-codex`](../../bundle/codex/README.md)：`dsh plugin --profile web add @deepseek-ai/dsh-codex`。

包根入口导出 Cordis 插件约定与 `CodexAdapter`；协议序列化、SSE 解析、OAuth resolve 与分片转换 helper 不属于该根约定。

## 配置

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

插件注册单一提供方路由 `openai-codex`。请求用 `provider: openai-codex` 选中它；其 `model` 原样作为线上 `model` 字符串。catalog 条目是建议性的。为 `openai-codex` 再注册另一个适配器会抛出 `LlmError('DUPLICATE_ADAPTER')`。

`reasoningEffort` 选择部署默认值，省略时回落到 `medium`。适配器自有的 `off` 会省略线上 `reasoning` 字段。`GenerateOptions.purpose: 'session-title'` 的请求也会强制 `off`。不支持的值在网络 I/O 之前以 `UNSUPPORTED_REASONING_EFFORT` 失败。`stop` 列表以 `UNSUPPORTED` 失败。

## 动态配置（settings + credentials）

连接事实不在加载时冻结。`resolveAdapterOptions` 是唯一的显式 resolve 步骤，适配器通过 thunk 在每次操作时重读。

- **`ctx.settings`** — 命名空间 `llm-codex`，同一套 `Config` schema，以 `cordis.yml` 条目为组合 `base`。
- **`ctx.credentials`** — 通过 `apiKeyEnv`（`CODEX_ACCESS_TOKEN`）的可选覆盖。存进去的值是静态 bearer token，这里不会刷新。
- **Codex CLI 会话文件** — 当凭据引用为空时，插件的 resolve 步骤读取 `authPath`，用公开的 Codex CLI client id 向 `https://auth.openai.com/oauth/token` 刷新即将过期的 JWT，并经 `dsh-atomic-write` 写回一对 token，让 Codex CLI 与 VS Code 共用同一个 refresh-token 所有者。

既没有覆盖、也没有会话文件的请求以 `MISSING_CREDENTIAL` 失败，并提示运行 `codex login`。路由保持注册。

## 应用归属

每个请求都携带 dsh-llm `attributionHeaders()` 的共享归属头。可选 Config `originator` 是 Codex 后端头，不是 `User-Agent` 的替换。不发送 OpenRouter 应用归属头。

## 协议格式说明

- 仅流式；`store: false`。系统文本成为顶层 `instructions`。工具 schema 使用 Responses 的 `{type:function,name,parameters}` 形式。
- `usage` 与 `finish` 推迟到 `[DONE]`。
- 工具调用 `arguments` 始终是原始 JSON 字符串。

## 错误

非 2xx 响应抛出带稳定代码的 `LlmError`：`AUTH`（401/403）、`QUOTA`、`RATE_LIMIT`、`CONTEXT_WINDOW_EXCEEDED`、`INVALID_REQUEST`、`SERVER`，其余为 `HTTP_<status>`。报告 `refresh_token_reused` 或 `invalid_grant` 的刷新失败是 `AUTH`，并让用户运行 `codex login`。协议违规抛出 `STREAM_CLOSED` 或 `MALFORMED_RESPONSE`。

## 模型体验

### Codex 请求

#### 模型看到什么

所选 Codex 模型把 harness 系统提示作为 Responses `instructions` 接收，把消息历史作为 input items，并把工具 schema 一并送出，不含适配器撰写的提示散文。先前的工具调用回放为 `function_call` / `function_call_output` 项。

#### Token 效果

精确输入由提供方分词决定。本适配器不保存 Codex 加密推理，因此不回传 reasoning。

#### KV 缓存效果

未改变的组装前缀有资格被提供方缓存复用；当线上包含 cached input tokens 时，本适配器在 usage 中上报。模型路由变化，或任何上游提示、schema、前缀或历史变化，都可能从第一个变化的 token 起阻止复用。

### Codex 响应

#### 模型看到什么

推理、文本和原始字符串工具参数被翻译成 harness 分片，供循环记录与组装。

#### Token 效果

生成 token 遵循请求已记录的推理力度和 `maxTokens`；只有循环保留的块会影响后续输入。

#### KV 缓存效果

循环保留的响应块追加到下一请求，并保持其更早的可复用前缀；丢弃的块没有后续缓存效果。更换提供方或模型会选择不同的缓存域。

## 已知限制与延期工作

- **这里不实现登录** — 运行官方 `codex login`。克隆一套 device-code 客户端会变成第二个 OAuth 产品。
- **ChatGPT Codex 可能要求第一方 `originator`** — 适配器始终发送 harness `User-Agent`，仅在 Config 设置时才加 `originator`。默认不会冒充 `codex_cli_rs`。
- **不支持 `stop` 序列** — Responses 路由没有 stop 字段；适配器抛出 `UNSUPPORTED`。
- **settings 的 `models` 列表会整表替换组合列表** — settings 层按字段合并，数组是一个字段。
- **请求使用原始 `fetch`，而不是 `@cordisjs/plugin-http`** — 没有共享的代理／拦截配置。
- **不要在这条路由旁边再配置 pi-ai 的 `openai-codex`** — 两者会争用同一个提供方键。
