---
name: vatra-session-orchestrator
description: 使用 Vatra 内置 Codex 式跨会话与模型调控 MCP（vatra-app-tools）：列出/读取会话、创建子任务会话、跨会话发消息协同以及按任务难度自主切换模型与思考程度。
---

# Vatra 跨会话编排与自调模型指南

当任务需要多会话并行推进、跨对话取回结论、或按当前推理复杂度切换模型与思考程度（`reasoningEffort`）时，直接使用内置工具（亦可通过 `mcp_call_tool` 调用 `builtin-vatra-app`）：

1. **查看会话与可用模型**：
   - `list_sessions({ includeModels: true })` 查看所有会话 ID、运行状态、当前模型与思考深度，以及全部已启用的模型连接与组合。
   - `read_session({ sessionId })` 读取目标会话最近消息内容（禁止凭猜测复述未读取会话的结果）。

2. **动态调整模型与思考程度（自调或他调）**：
   - 调整当前会话：`configure_session({ sessionId: "self", modelId: "deepseek-v4-pro", reasoningEffort: "high" })`。
   - 简单汇总或格式转换可切低思考（`low` / `off`），复杂证明/排错可切高思考（`high` / `xhigh` / `max`）；新配置立即持久化并在后续步骤生效。

3. **新建会话与跨会话发消息协同**：
   - `create_session({ title, modelId, reasoningEffort, workspaceDir, handoffSummary, initialMessage, wait })`：创建一个隔离上下文的新会话，可选 `forkFromSessionId` 复制历史，并可携带 `initialMessage` 立即运行。
   - `send_session_message({ sessionId, message, modelId, reasoningEffort, whenBusy, wait })`：向已有会话发送指令并按需切模型；`wait: true` 同步等待对方回答，`wait: false` 后台异步流式推进。

4. **约束边界**：
   - 严禁通过 `send_session_message` 给当前自身会话发消息（应直接推理或用 `configure_session`）。
   - 跨会话级联最多 3 跳，避免环形互调；禁止试图提权其他会话到 `full` 完全访问模式。
