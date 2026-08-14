# `@deepseek-ai/dsh-codex`

[English](README.md) | 中文

可安装的 Codex 组合包。[`cordis.patch.yml`](cordis.patch.yml) 把 [`dsh-llm-codex`](../../llm/llm-codex/README.md) 插入已经叠了 `dsh-base` 的 profile，因此 Models 目录会多出 `openai-codex` 路由，且不改 DeepSeek 默认模型。

这是 `dsh plugin` 安装的包：

```sh
dsh plugin --profile web add @deepseek-ai/dsh-codex
```

登录仍由官方 Codex CLI 完成：运行 `codex login`，由它写入 `~/.codex/auth.json`（或 `$CODEX_HOME/auth.json`）。适配器就地刷新该文件。不要在同一 profile 上再配置 `llm-pi-ai.providers.openai-codex`。

## 模型体验

间接地，通过本 patch 挂到 `ctx.llm` 上的 Codex 适配器。

#### KV 缓存效果

没有直接效果；插入的适配器拥有请求前缀与缓存上报。

## 已知限制与延期工作

- **不是随附的 profile 模板** — 用 `dsh plugin add` 装到 `web` 或 `headless` 上；没有 `dsh --profile codex` 模板。
- **ChatGPT Codex 可能要求第一方 `originator`** — 若后端拒绝 harness 的 `User-Agent`，在 settings 里设置 `llm-codex.originator`。适配器不会替换该 `User-Agent`。
