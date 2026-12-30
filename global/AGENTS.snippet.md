<!-- CODEX-AGENT-WORKFLOW:GLOBAL:START -->
## 全项目工具工作流（强制入口）

本规则对所有 Codex 项目和所有新对话生效。凡任务需要写入文件、运行脚本、构建测试、调用本地 Agent 工具、跨多步执行或产生外部副作用，必须先读取并按 `{{CODEX_HOME}}\AGENT_WORKFLOW.md` 执行。纯问答和纯只读说明可以跳过任务工单，但仍遵守权限和安全边界。

目标项目若有更严格的路径、审批或数据规则，以更严格规则为准；不能因此绕过 `agent-tools` 的健康检查、任务租约、产物单写者锁、交接、机器验证、审计或恢复流程。
<!-- CODEX-AGENT-WORKFLOW:GLOBAL:END -->
