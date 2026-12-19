# ACP 方言投影与活体验收清单（R17）

范围：R17（主流高频 CLI 的专属 ACP 方言归一化与活体验证脚手架）。本清单将三类事实严格区分：**适配器私有方言归一化代码**、**脱敏 Fixture 离线回归**、**真实 CLI 活体握手与对话证据**。拥有方言归一化代码或通过脱敏 Fixture 测试，绝不自动把适配器的 `AcpCapability` 从 `unverified` 升级为 `supported`。

## 2026-12-19 补充验证

Windows x64 使用独立的 CLI 二进制进行 ACP v1 初始化。测试只核对协议返回，没有发送模型提示词。以下入口保留 `unverified`，完整对话、工具调用、取消、恢复和跨设备审批仍需实际运行。

| 工具 | 版本 | 证据 |
|---|---|---|
| GitHub Copilot CLI | 1.0.129 | [初始化样本](../../tests/fixtures/copilot/acp-initialize.json) |
| Goose | 1.64.0 | [初始化样本](../../tests/fixtures/goose/acp-initialize.json) |

运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib null_raw_input_and_empty_label_keep_the_plan_visible` 可复验字段回退。当 `rawInput` 和 `input` 同时为空，OpenCode 仍能从 `args` 读取计划。条目名称优先取首个非空文本，次序由各适配器声明。Antigravity、Cline、Cursor 和 Kimi Code 同样保留空字段后的参数回退。

## 当前验收矩阵

| 目标 (`tool_id`) | 适配器方言模块 | ACP 入口命令 | 脱敏 Fixture | 活体握手 (`initialize`) | 活体对话（Plan / Subagent / AskUser / Usage） | 当前发布状态 |
| --- | --- | --- | --- | --- | --- | --- |
| `open_code` | `src-tauri/src/adapters/opencode/acp.rs` | `opencode acp` | `tests/fixtures/acp/opencode-v1-v2.json` | 2026-11-26 Windows `opencode 2.3.0` 握手已记录 | 未实机运行 | `unverified` |
| `cursor` | `src-tauri/src/adapters/cursor/acp.rs` | `cursor-agent acp` | `tests/fixtures/acp/cursor-v1-v2.json` | 未实机运行 | 未实机运行 | `unverified` |
| `kimi_code` | `src-tauri/src/adapters/kimi_code/acp.rs` | `kimi acp` | `tests/fixtures/acp/kimi-code-v1-v2.json` | 2026-11-26 Windows `kimi 2.7.0` 握手已记录 | 未实机运行 | `unverified` |
| `cline` | `src-tauri/src/adapters/cline/acp.rs` | `cline --acp` | `tests/fixtures/acp/cline-v1-v2.json` | 未实机运行 | 未实机运行 | `unverified` |

> **诚实边界**：上述四个适配器在真实 CLI 活体验收完成并补充下方四类观察证据前，全部保持 `AcpCapability::unverified(...)`。

## 升级为 `supported` 所需的四类活体观察事实

每个目标在把 `AcpCapability::unverified` 改为 `AcpCapability::supported` 前，必须真实记录：

1. **真实握手（`initialize` + `session/new`）**：记录 CLI 版本、操作系统平台、协商协议版本（v1 / v2）以及声明的 `agentCapabilities` / `authMethods`。
2. **工具与权限闭环**：真实对话中触发至少一次文件读写/命令执行权限请求，确认 `Manual` / `Workspace Safe` 拦截与放行行为符合预期，且无敏感凭据泄露。
3. **方言事件投影**：真实观察到该 CLI 的 Plan、Subagent、AskUser 或 `_meta` 用量至少两类核心事件，确认投影为统一时间线卡片；同时确认未知工具保持通用卡片不中断会话流。
4. **生命周期收口**：真实验证 `session/cancel` 中断与 `session/load` 或 `session/resume` 恢复无进程泄漏、无撞锁。

## 验证命令

### 离线检查（默认，零模型费用，不依赖本机 CLI）

```sh
node scripts/verify-acp-dialects.mjs
node scripts/verify-acp-dialects.mjs --json
```

离线检查核对：
- 四个目标的方言模块存在于各自适配器目录下，且共享 `src-tauri/src/acp/` 中不存在对具体 CLI ID 的硬编码分发；
- 四个脱敏 Fixture 均符合预期 JSON 结构且不包含任何真实凭据或未脱敏私钥；
- 本文档矩阵中的状态与适配器源码中的 `AcpCapability::unverified` 声明保持一致。

### 活体验收（显式启用，可能产生推理费用）

```sh
export CLIORA_LIVE_ACP_TESTS=1
export CLIORA_LIVE_ACP_PLAN=/abs/path/acp-dialect-live-plan.json
export CLIORA_LIVE_ACP_TOOLS=open_code,cursor,kimi_code,cline  # 可选：限定目标
node scripts/verify-acp-dialects.mjs --live
```

计划文件由操作者在真机环境提供（不硬编码在本仓库中）：

```json
{
  "targets": [
    {
      "toolId": "open_code",
      "command": "opencode",
      "args": ["acp"],
      "cwd": "/tmp/cliora-acp-sandbox",
      "timeoutMs": 15000
    }
  ]
}
```

脚本仅发送标准 JSON-RPC `initialize` 握手探测（并在可选配置 `probeSessionNew: true` 时执行一次空目录 `session/new`），返回退出码：
- `0`：选中的全部目标通过；
- `1`：至少一个目标失败；
- `2`：参数或计划格式错误；
- `3`：请求了 `--live` 但未设置 `CLIORA_LIVE_ACP_TESTS=1` 或未提供有效 `CLIORA_LIVE_ACP_PLAN`。
