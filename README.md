# Codex Agent Workflow

一个面向 Windows 本机的轻量多 Agent 协同控制面：把任务、租约、文件锁、交接、并发调度、机器验证、脱敏审计、指标和故障恢复统一到 `agent-tools` 命令中。

它不依赖 Redis、PostgreSQL、消息队列或常驻调度服务；状态由工作区内的原子文件和 JSON 保存，适合个人电脑上的 Codex、TRAE、WorkBuddy、DeepSeek Harness、Marvis 与 OpenClaw 协同。

## 核心能力

- 单一入口：`agent-tools`。
- 任务 schema v2 与机器校验。
- 原子任务租约、心跳与过期回收。
- 工作区产物锁，阻止两个代理同时写同一文件或父子路径。
- 强制路由的结构化 handoff 交接包。
- 机器可读能力注册表与全局/单工具并发槽。
- 真实命令验证，保存退出码、超时、耗时、输出哈希与脱敏尾部。
- 应用进程监督、日志脱敏、轮转与 `EPIPE` 防护。
- 脱敏审计、命令/任务指标和 dry-run/apply 恢复。
- 60 项无第三方依赖的 Node 测试。

## 环境要求

- Windows 10/11。
- Node.js 22 或更高版本（当前在 Node 24 上测试）。
- PowerShell 5.1 或 PowerShell 7。
- 可选：Git、NVIDIA GPU，以及 `agents/capabilities.json` 中登记的本地应用。

不同应用的安装路径因机器而异。编辑 `agents/capabilities.json` 和 `tools/tool-hub.js`，或设置 `TRAE_EXE`、`MARVIS_INSTALL_DIR` 等环境变量以匹配本机。

## 安装

```powershell
git clone https://github.com/LoveCXYforeveR/codex-agent-workflow.git
cd codex-agent-workflow
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File scripts\Install-AgentTools.ps1
```

安装脚本会幂等创建：

- `%USERPROFILE%\.agent-tools` → 仓库 `tools/` 的目录联接；
- `%APPDATA%\npm\agent-tools.cmd` → 全局命令包装器；
- `%USERPROFILE%\.codex\AGENT_WORKFLOW.md` → 全局工具工作流；
- `%USERPROFILE%\.codex\AGENTS.md` 中带标记的全局强制入口。

不修改全局规则时可使用：

```powershell
scripts\Install-AgentTools.ps1 -SkipGlobalRules
```

## 快速开始

```powershell
agent-tools doctor
agent-tools capacity
agent-tools capabilities
agent-tools scheduler

scripts\New-ToolTask.ps1 -TaskId demo -Tools codex
agent-tools tasks check demo
agent-tools tasks claim demo --tool codex --owner demo-agent

agent-tools artifacts lock deliverables\result.md --task demo --lease <lease-id>
agent-tools tasks verify demo --command "npm test" --cwd . --timeout 300 --label "demo tests"
agent-tools tasks finish demo --lease <lease-id> --status verified --evidence "verification passed"
```

阶段交接：

```powershell
agent-tools tasks handoff demo --lease <lease-id> --to trae --summary "analysis complete" --next-action "implement and test" --artifact deliverables\result.md
agent-tools tasks handoffs demo
```

观测与恢复：

```powershell
agent-tools metrics --since-hours 24
agent-tools recover
agent-tools recover --apply
```

## 工作流

1. `doctor` 检查环境，`capacity/scheduler/capabilities` 检查资源与工具槽位。
2. 创建并校验 schema v2 任务。
3. `tasks claim` 获取任务租约。
4. `artifacts lock` 登记单写者文件锁。
5. 通过统一入口调用工具，长任务按时 heartbeat。
6. 使用 `tasks handoff` 交接给下一位代理。
7. 使用 `tasks verify` 执行真实验收。
8. 使用 `tasks finish` 完成，自动释放租约和产物锁。
9. 使用 `metrics` 复盘，异常后使用 `recover`。

简单问答和纯只读说明不需要创建任务；写入、脚本、构建测试、本地 Agent 调用和多步骤任务应使用完整流程。

## 安全边界

- 运行记录、提示词、handoff 正文和输出不默认提交到 Git。
- 日志和证据对常见令牌、Bearer、JWT、密码进行脱敏；原始输出不进入验证证据，仅保存哈希与脱敏尾部。
- 外部发送、发布、提交表单、购买、删除和凭据操作必须取得用户的明确授权。
- 产物锁是调用层强制规则；操作系统不会阻止未经 `agent-tools` 的程序直接改文件。

## 目录

| 路径 | 内容 |
|---|---|
| `agents/capabilities.json` | 工具职责、控制面、资源类型和并发槽 |
| `tools/tool-hub.js` | `agent-tools` 主入口 |
| `tools/lib/` | 租约、锁、调度、指标、恢复、验证与脱敏实现 |
| `tools/tests/` | Node 内置测试与故障注入夹具 |
| `scripts/` | 安装、任务创建和工作区状态脚本 |
| `TASK_SCHEMA.md` | 任务、租约、锁、handoff、验证和恢复契约 |
| `TOOL_ROUTING.md` | 多工具分工与路由 |
| `global/` | 全局 Codex 工作流模板 |
| `docs/ARCHITECTURE.md` | 分层结构与状态边界 |

## 测试

```powershell
cd tools
npm test
```

测试覆盖并发 claim、过期回收、产物锁冲突、handoff 路由、调度准入、GPU 快照缓存、指标聚合、恢复、机器验证、脱敏和 Windows 原子写重试。

## 许可证状态

本仓库目前没有附加开源许可证。公开可见不代表授予复制、修改、再分发或商业使用许可；如需复用代码，请先取得仓库所有者的明确授权，或等待后续补充正式许可证。
