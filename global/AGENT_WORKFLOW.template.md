# Codex 全项目工具工作流

本文件适用于这台电脑上所有 Codex 项目和新对话。目标项目的 `AGENTS.md` 若规定了更严格的路径、权限、审批或数据边界，以更严格规则为准；工具调用生命周期仍按本流程执行。

## 何时必须使用

- 简单概念解释、问答、纯信息读取：直接回答，不必创建任务。
- 写入文件、运行脚本、构建、测试、调用本地 Agent 工具、跨多个步骤或可能产生外部副作用：进入完整流程。

## 控制面与项目边界

- 工具编排记录默认保存在 `{{REPO_ROOT}}`。
- 开始前读取该目录的 `AGENTS.md`、`TOOL_ROUTING.md`、`TASK_SCHEMA.md` 和相关项目 `AGENTS.md`。
- 代码和用户产物留在目标项目或用户明确授权的工作区；任务提示、运行证据、交接包和最终交付按控制面规则保存。
- 目标项目已有明确等效控制面时，优先使用项目规定的位置，但不得降低本流程的租约、单写者、验证和审计要求。

## 标准流程

1. 运行 `agent-tools doctor`；再用 `agent-tools capacity`、`agent-tools scheduler` 和 `agent-tools capabilities` 核对资源与工具槽位。
2. 用 `scripts\New-ToolTask.ps1` 创建工作记录，并运行 `agent-tools tasks check <task-id>`。
3. 用 `agent-tools tasks claim` 领取任务；不得绕过容量、租约或路由错误。
4. 写共享文件或目录前运行 `agent-tools artifacts lock`。
5. 需要应用时统一通过 `agent-tools ensure <tool>` 启动并复用在线实例。
6. 通过统一入口调用工具，长任务按期 heartbeat。
7. 跨工具协作使用 `agent-tools tasks handoff`，接手工具读取 `tasks handoffs`。
8. 有可执行验收时运行 `agent-tools tasks verify`；失败证据不能用文字 pass 覆盖。
9. 用 `agent-tools tasks finish` 完成并释放租约与产物锁。
10. 用 `agent-tools metrics` 复盘；异常后先运行只读 `agent-tools recover`。

## GitHub 优先复用

新增功能、工作流、Agent 协同、开发工具或自动化前，先查真实 GitHub 源码和许可证，至少比较三个可信项目。许可证允许时可以复用并修改，保留来源和许可证；不允许时只学习机制并独立实现。

## 安全与验证

- 并发代理必须使用任务租约和产物锁。
- leaseId、令牌、密钥和敏感正文不得进入日志、报告、交接包或聊天。
- 发送、发布、提交、购买、删除、凭据或高成本操作前必须取得明确授权。
- 工具缺失或验证失败时如实报告，不伪造成功。
