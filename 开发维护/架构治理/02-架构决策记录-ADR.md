# Vatra 架构决策记录（ADR）

## ADR-001：保持 `protocol.ts` 与 `rpc-router.ts` 的 1:1 契约兼容性
- **背景**：`tests/parity-contract.test.ts` 静态核验 `RPC_METHODS` 声明、后端 `case "<method>":` 路由分支与前端 `callRpc("<method>", ...)` 字面量调用 1:1 对齐。
- **决策**：将 `protocol.ts` 类型按领域拆分为 `domain-types.ts`、`rpc-contract.ts`、`stream-events.ts` 后继续通过 `protocol.ts` 统一 `export *`；将 `rpc-router.ts` 的重逻辑（文件动作、导出、Git、语音等）下沉到独立领域模块，但保留 `dispatchRpc` 顶层清晰的一行式 `case "<method>":` 分发。
- **后果**：外部与测试契约零破坏，同时实现协议清晰分域与路由文件大幅瘦身。

## ADR-002：彻底消除阶段历史编号，确立唯一工具注册中心
- **背景**：工具按阶段 2/3/4/5/6/7 演进，留下 `buildStage4RuntimeContext`、`executeStage4ToolCall`、`executeStage3OrWorkspaceCall`、`isMutatingStage5Or6` 等跨语义混杂命名与 3 套并行工具清单。
- **决策**：建设单一深模块 `src/backend/tools/tool-registry.ts`，以业务语义（`read` / `write` / `exec` / `external-mcp` / `ui-handoff`）取代阶段编号。Deletion Test：删除历史阶段后缀方法后调用方复杂度不升反降。

## ADR-003：本地离线语音转写采用 WAV PCM 直录 + 本机 Whisper 离线环境变量/venv 探测
- **背景**：Electron 渲染进程不捆绑 `ffmpeg`，直接录制 `webm/opus` 会增加后端转码依赖；而本机已安装 Whisper `base`（`faster_whisper`）与 macOS `osascript` 繁转简。
- **决策**：前端 `wav-recorder.ts` 通过标准 Web Audio API 输出 16kHz 16-bit PCM WAV Base64，后端 `voice-transcribe.ts` 零网络请求（`HF_HUB_OFFLINE=1`）优先使用 `VATRA_STT_PYTHON` / 现成 Python STT venv 或测试桩 `VATRA_MOCK_STT_TEXT`；并写入 `NSMicrophoneUsageDescription`。

## ADR-004：架构门禁自动化
- **决策**：将分层依赖方向、Tarjan 有向图零环检测、单文件行数上限（`.ts/.tsx <= 1250`、`.css <= 1500`）与零遗留标识符检测写入 `tests/architecture-governance.test.ts`，成为每次 `npm test` 的硬门槛。

## ADR-005：共享协议分域与跨层基础工具/网络策略单源化
- **决策**：`src/shared/protocol.ts` 拆分为 `src/shared/protocol/{domain-types,rpc-contract,stream-events}.ts` 并以 `export *` 保持 barrel 兼容性；路径文件名解析与安全 JSON 解析统一收敛到 `src/shared/path-utils.ts`；环回判定、私网 SSRF 拦截与本地端点判定统一收敛到 `src/backend/net-policy.ts`，消除 6 处重复实现。

## ADR-006：前端样式正交分层与状态/视图无环拆解
- **决策**：`vatra.css` 按零花括号顶层分段拆分为 `01..05` 五份样式模块；`App.tsx` 拆出 `state/session-stream-reducer.ts`、`state/use-vatra-{chat,domain,workspace-and-settings}*.ts` 与 `TopbarWorkspaceControl.tsx`；`MessageList.tsx` 将可复用辅助与时间线抽入 `chat/ToolCallsTimeline.tsx`（含 `extractSelectionWithLatex`）并由 `chat/UserAndBlindBlocks.tsx` 单向复用，消除双向循环依赖；`SettingsModal`、`WorkbenchPanel`、`Composer`、`Sidebar` 分别按页签与内聚区块拆入对应子目录。
- **后果**：全库 `.ts/.tsx` 上限收敛至 `1,234` 行、`.css` 收敛至 `1,231` 行，且保持 `src/renderer/**` 内零 `\u00b7` 与 `callRpc` 100% 契约对齐。

## ADR-007：12 种 AI Agent 设计模式统一闭环与 KV 前缀缓存保护
- **背景**：需在单/双模型推演、工具循环与前端消息轨迹间形成完备的 12 种 Agent 设计模式（`Tool Use` / `ReAct` / `Planning` / `Prompt Chaining` / `Routing` / `Parallelization` / `Reflection` / `Evaluator-Optimizer` / `Orchestrator-Workers` / `Multi-Agent` / `Memory` / `Human-in-the-Loop`），同时避免每轮动态内容破坏本地 Qwen4 与云端模型的 KV 前缀缓存。
- **决策**：
  1. `runtime-context.ts` 仅生成静态稳定系统提示词；每轮变化的路由策略 `[路由策略：...]`（`intent-router.ts`）与相关性召回记忆（`memory-store.ts`）统一作为尾部块拼接到 `frozenHistory` 末条 `user` 消息（不修改数据库原始提问）。
  2. 文档等专项路由结果不达标时，由 `turn-runner.ts` 调用 `turn-modes.ts` 导出的共用 `executeRoutedRepairPass`（内置完整 `baseTools`、工具批执行、审批与检查点）执行最多 4 步可调工具的真实补救闭环，禁止孤立无工具补写分支。
  3. 全链路 `TurnPatternTrace` 持久化于 `messages.pattern_trace_json`，流式通过 `trace.updated` 推送至 `AgentPatternTrace.tsx` / `ToolCallsTimeline.tsx` 渐进披露。
- **后果**：12 模式可观可控，且经真机 Qwen4 多轮验证前缀缓存命中率无损。

## ADR-008：全量品牌归一 `Vatra` 与四文件兼容迁移白名单
- **决策**：全库标识、Bundle ID（`app.vatra.desktop`）、Skills/MCP（`vatra-*`）、GitHub 仓库（`Viniper-Chu/vatra`）统一为 **Vatra**；仅允许 `src/backend/server.ts`、`src/backend/db/schema-migrations.ts`、`src/backend/keychain.ts`、`scripts/retire-viniper-and-deploy.mjs` 保留对历史 `vatre` 库文件、钥匙串、内置表行、应用包及 `~/.vatre` 目录的只读/一次性迁入兼容，由 `tests/architecture-governance.test.ts` 强制防回归。

## 待用户 `/grill-me` 最终拍板的发布决策
1. GitHub 仓库 `Viniper-Chu/vatra` 可见性：`Public`（推荐，支持免令牌更新检测）vs `Private`。
2. 本机默认连接预设（`18080` Qwen4 / `18765` 数研桥）面向 GitHub 外部用户的初始呈现方式。
3. 正式退役 `/Applications/Viniper.app` 与旧 `/Applications/Vatre.app` 预览包（保留用户数据目录）、重签覆盖安装 `/Applications/Vatra.app v0.0.1` 及推送发布 GitHub `v0.0.1` Release 的最终确认。
