# Codex agent 示例

[English](README.md) | 中文

无密钥组合：通过真实 Loader 启动 [`dsh-llm-codex`](../../packages/llm/llm-codex/README.md)，并断言 `openai-codex` 路由。登录仍走官方 `codex login`。

用插件市场组合包把同一适配器装进产品 profile：

```sh
dsh plugin --profile web add @deepseek-ai/dsh-codex
```
