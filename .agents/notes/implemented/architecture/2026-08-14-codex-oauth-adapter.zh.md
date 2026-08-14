# Agent Note: 作为官方 LLM 适配器组合包的 Codex OAuth

Status: implemented

[English](2026-08-14-codex-oauth-adapter.md) | 中文

## 问题

已经运行过官方 `codex login` 的用户，在 `~/.codex/auth.json` 里有一份可用的 ChatGPT Codex 会话。harness LLM seam 已经能挂第三个适配器，但 `dsh-llm-pi-ai` 会扣下 `openai-codex`，因为它构造 `Models` 时没有凭据存储、也不刷新。`dsh-credentials` 是 POSIX 环境变量形态，返回的是静态字符串。把 OAuth 文件 I/O 放进 `stream()` 会违反适配器 cookbook：密钥是 cordis 原生的，适配器只做传输。

再克隆一套 device-code 登录，会在 Codex CLI 和 VS Code 旁边变成第二个 OAuth 产品。这些客户端共用一个 refresh token；第二个写入方会触发 `refresh_token_reused`。

## 决策

`@deepseek-ai/dsh-llm-codex` 是第三个适配器孪生：对 `POST {baseURL}/responses` 做直接 `fetch` + SSE，以 `openai-codex` 注册到 `ctx.llm`。它遵循与 `dsh-llm-deepseek` 相同的插件约定：`name` / `inject` / `Config` / `apply`、无 default export、`resolveAdapterOptions` 作为唯一显式 resolve 步骤、settings 命名空间 `llm-codex`，以及每个请求都带 `attributionHeaders()`。

插件拥有凭据策略。`resolveApiKey` 先对 `CODEX_ACCESS_TOKEN` 尝试 `ctx.credentials` / 启动环境。该引用为空时，`oauth.ts` 读取官方 Codex CLI 会话文件，用 client id `app_EMoamEEZ73f0CkXaXp7hrann` 向 `https://auth.openai.com/oauth/token` 刷新即将过期的 JWT，并经 `dsh-atomic-write` 在写锁下写回一对 token。登录仍是 `codex login`。

`@deepseek-ai/dsh-codex` 是可安装组合包。用户用 `dsh plugin --profile web add @deepseek-ai/dsh-codex` 添加它。它不是 `dsh-base` 行，也不是随附 profile 模板，因此 DeepSeek 默认模型不变。

`originator` 是可选 Config 头。适配器绝不替换 harness `User-Agent`。stop 序列抛出 `UNSUPPORTED`。图片抛出 `UNSUPPORTED_CONTENT`。

## 考虑过的替代方案

**给 `dsh-llm-pi-ai` 加上 OAuth。** 否决。该包的文档设计是带库的 catalog，没有凭据存储，也没有登录。把 Codex 刷新塞进去会打破它的已知限制，并混用两套适配器内部实现。

**再做一个 OAuth 用的 `ctx.credentials` 提供方。** 否决。凭据 Service Definition 是一个服务；第二个 `CredentialProvider` 不能也叫 `ctx.credentials`。加宽那条 seam 是另一个决策。

**把 Codex device-code 登录克隆进 dsh。** 否决。官方 `codex login` 已经写入共享会话文件。第二个客户端会抢 refresh token。

**把适配器写进 `dsh-base`。** 本次否决。Codex 是可选的、可按插件市场安装的。放进 base 会让每个不想要它的 profile 都加载这条路由。

**默认把 `User-Agent` 冒充成 `codex_cli_rs`。** 否决。强制应用归属要求 harness 身份。需要 Codex 后端 `originator` 的部署在 Config 里设置。

## 后果

安装了该组合包的 profile 在 `codex login` 之后可以选用 `openai-codex`，不需要 DeepSeek key。ChatGPT Codex 仍可能拒绝诚实归属；那留在 Config／已知限制里，而不是暗中伪装。刷新写回让 Codex CLI 与 VS Code 保持同步，被复用的 refresh token 以 `AUTH` 失败关闭。
