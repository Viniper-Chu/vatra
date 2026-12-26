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

## ADR-009：厂商推理签名回放、流式韧性与 Claude 式过程时间线
- **背景**：① Anthropic 开启 adaptive/extended thinking 时，工具循环的下一次请求必须原样带回同一步的 `thinking`/`redacted_thinking` 块及签名，原实现丢弃签名会导致多步工具调用 400；Gemini 3 思考模型的 `functionCall` 需回传 `thoughtSignature`，且工具调用 id 每步都是 `gem_call_0` 会跨步重复。② 厂商在 200 响应体里下发的过载/限流错误帧被静默吞掉，回合以空答复“成功”结束。③ OpenAI 兼容层缺 `index` 的并行工具调用会被拼进同一槽位。④ 思考内容集中在顶部方框，无法看出与工具动作的先后关系。
- **决策**：
  1. 新增 `ProviderReplayState`（`AgentStepRecord.replay`），适配器以 `replay-state` 事件上报，仅在「同协议 + 同模型」时回放；上下文压缩剥离早期步骤推理时一并释放签名。
  2. `ProviderStreamError` + `isRetryableStreamError`：流内错误帧显式抛出；在本步尚未产出任何推理/正文/工具调用时，对过载、限流、断流整步重试 2 次（1.5s / 4s 退避），主回合与子智能体同策略。
  3. Anthropic 请求：滚动缓存断点（system + tools + 末两条消息，共 ≤4 个）；`max_tokens` 取模型元数据；400 参数回退链 adaptive → 固定预算 → 关闭思考。
  4. `tool-call-start` / `tool.preparing`：工具名一确定即播报，长文件写入期间显示「正在编写文件」。
  5. 前端过程区改为单一时间线：思考分段按时间穿插在叙述与动作之间，完成后折叠为「思考了 N 秒」，纯思考答复只显示一行；折叠抬头给出整轮动作总览。
  6. 基座系统提示词改为分节、静态的行为准则，不再罗列工具 Schema（以实际下发的工具列表为准），并约定“工具调用前一句话说明意图”以匹配时间线呈现。
- **后果**：新增 `tests/stage20-provider-replay-and-stream-resilience.test.ts`（7 项，含端到端回合）；`stage7` 缓存断点断言与 `stage16` 界面断言随设计更新。

## ADR-010：Claude Desktop 风格全界面对齐与外观偏好扩展（v0.0.8）
- **背景**：为使主对话区、底部模型与权限选择器、左右边栏、设置中心与二级管理页拥有统一的静谧桌面交互风格，同时新增「回复字体」「对话记录宽度」「动效」持久配置项并保持 `db.ts` / `Composer.tsx` / `App.tsx` 单文件行数预算与 RPC 契约 1:1 对齐。
- **决策**：
  1. 新增外观设置 `replyFontFamily`（`sans`/`serif`）、`chatWidthMode`（`narrow`/`wide`）、`reduceMotion`（`system`/`on`/`off`），经由 `schema-migrations.ts` + `db.ts` 落库，复用既有 `settings.update` RPC 路由，由 `App.tsx` 同步至 `html[data-*]` 属性驱动样式切换。
  2. 拆分 `src/renderer/components/composer/ComposerModelAndPermMenus.tsx` 承载「思考强度 / 更多模型」自适应方向双级级联弹层与宽松两行式「权限模式」弹层，避免 `Composer.tsx` 突破行数限制，并用 `.v-cascade-popover-root` 显式豁免级联容器的纵向裁剪。
  3. 对话过程卡改为横向发丝线圆角容器 + `ClaudeSparkleClusterIcon` 珊瑚红五点运行头 + 折叠态思考单行摘要；左侧栏新增「搜索（⌘K）」命令面板入口；工作台「进度」页签置顶「进度」步骤轨道与「本次会话中已使用」卡片；设置弹窗新增左栏「搜索设置…」与双组导航，并将「通用 / 外观 / 记忆」统一为无框横线分隔行及主题三图标切换器。
- **后果**：新增 `tests/stage21-claude-ui-and-settings-v008.test.ts`，全库保持 `.ts/.tsx <= 1250` 行、`.css <= 1500` 行及 `src/renderer/**` 零 `\u00b7`。

## ADR-011：`/compact` 闭环、悬停滚屏文件名、动态无穷符号、自定义头像与融合进度工作台（v0.0.9）
- **背景**：v0.0.8 后反馈集中在 6 项高频体验问题：① `/compact` 在输入框点选未填充英文指令且直接发送会走普通聊天或因单轮消息数不足无法压缩；② 长文件名以 `...` 截断导致同名/深层路径难辨；③ 思考中无穷符号需更强流动动感与艺术色彩；④ 用户希望自定义头像并持久跨侧边栏与消息气泡显示；⑤ 右侧「进度」工作台需要同时具备 Claude 的轻量双卡片与 Antigravity 的百分比进度条、步骤说明展开、回退阶段识别与变更文件行级增删统计；⑥ `App.tsx` 与 `db.ts` 需保持单文件 1,250 行架构门禁。
- **决策**：
  1. 新增跨端 `parseCompactCommand` 识别 `/compact [focusHint]`；点击 `/` 菜单或 `+` 面板统一填入 `"/compact "` 并定位光标至末尾，发送/回车（含运行中抢先）统一拦截转调 `chat.compact`，并在 `context-compactor.ts` 对 `<= 2` 条消息同样允许归档压缩，`Composer` 上方以 `.v-compact-status-strip` 即时播报结果。
  2. 新建 `HoverScrollLabel.tsx` + `ResizeObserver` 溢出测量，配合 `.v-hover-scroll` 裁剪遮罩与 `--v-scroll-dist` 悬浮平滑横移，替代过程时间线、文件变更栏、引用附件、顶栏工作区按钮与进度工作台中的 `...` 截断。
  3. 重构 `AsymmetricInfinityMark` 为多段渐变（蓝/青/珊瑚橙/琥珀金）与双向流动彗尾层，并将 `ThoughtRow` 思考中状态统一切换至该动态标识（同时尊重 `reduceMotion`）。
  4. 拆出 `src/backend/db/settings-repo.ts` 保持 `db.ts` 精简；新增 `userAvatarDataUrl` 安全归一化（仅允许 `<= 512KB` 图片 Base64 Data URL）、`settings.user_avatar_data_url` 迁移、`UserAvatar.tsx`（5 款艺术 SVG 预设 + 192px Canvas 中心裁剪）与设置「通用 → 个人形象」上传入口。
  5. 新建 `WorkbenchProgressPane.tsx` 融合「进度」头部比例进度条、可展开说明的步骤列表、无结构化步骤时的回合动作智能回退提取，以及「本次会话中已使用」工作区+可预览文件列表（带 Hover 滚屏与 +/- 行数统计）；在 `TopbarWorkspaceControl` 新增「进度」快捷胶囊并在 `steps.updated` / `goal.updated` 时自动打开；同时从 `App.tsx` 抽出 `useVatraDomAndGlobalShortcuts` 守住 `< 1,250` 行门禁。
- **后果**：新增 `tests/stage22-compact-marquee-infinity-avatar-progress-v009.test.ts` 覆盖全链路与静态契约，所有文件继续满足行数、零中点符与 `parity-contract` 门禁。

## ADR-012：Claude 分层流式输出、右上内容贴合浮动进度卡与高反差三维配图/TeX 盒宽自适配排版引擎（v0.0.10）
- **背景**：v0.0.9 实机与试卷对比揭示 4 类深度结构问题：① 主对话流把中途叙述、思考与工具动作包裹进同一外框并附带冗余前置图标列与 `X/Y 步` 计数，底栏遥测长期刺眼；② 右侧「进度」在无待审批 `/plan` 时仍以全高 5 选项卡停靠侧栏占屏，竖线轨道在缺失变量与 Halo 遮罩下出现断线；③ `math-plot-engine.ts` 的 `solid_3d` 不支持整型顶点下标 `faces` 导致四棱锥缺棱共线、PyMuPDF NanoSVG 忽略 `stroke-dasharray` 使背面虚线变实线、点标签压线；④ `math-doc-engine.ts` 用字符长度估测选项列宽造成宽选项溢出 2 列却未切至 4 行、`unicode-math` 下 `\boldsymbol` 呈正体、`xeCJK` 吞噬中文后填空空格且页外 `\vspace` 被分页吞并。
- **决策**：
  1. 重构 `InterleavedTurnStream.tsx`、`MessageList.tsx`（路径 `shortenDisplayPath`）与 `06-turn-review-telemetry.css`：将 `.v-interleaved-narration` 全幅无框直排于主画布，相邻轨迹项收拢进缩进 `22px` 的画布透明 `.v-tl` 扁平表格（去掉前置图标列，保留右侧 `›` 与外层 `[总结/动作] [耗时] [+N -M] [›]`）；Shell 首行意图提炼收起长脚本；尾栏 `.v-msg-usage-item` 默认弱化至 `0.35` 仅悬浮渐显。
  2. 改造右侧「进度」为内容高度贴合的右上浮动单卡（`data-floating-progress="true"`）：仅在存在 `draft`/`awaiting_approval` 规划方案时停靠 5 选项卡工作台；常规进度下隐藏选项卡头与 `×`、移除百分比进度条与数量胶囊，将「进度」与「本次会话中已使用」合并入单张 `.v-wb-claude-card`（`.v-wb-claude-divider` 分隔），采用 `--border-tl` 连续 `1.5px` 竖线轨道与仅在 `in_progress` 裁出缺口的珊瑚红节点；顶栏改用纯图标 `ClaudeProgressListIcon`。
  3. 全面升级 `math-plot-engine.ts`：支持整型下标 `faces` 自动提取并去重全部棱与 Newell 外法向、非共线抗退化三维投影择优、全线段及已放字标防碰撞偏移算法（避开非端点穿行棱与辅助线），并在导出矢量 PDF / 240 DPI PNG 前显式展开 `<line>/<path>/<circle>` 虚线子段；学生题图强制纯黑白无辅助线，教师解析另配 `teacherFigurePath`。
  4. 抽出 `src/backend/math-handout-tex.ts`：以 `\sbox` + `\wd` + `\VatraSyncHeight` 在 XeLaTeX 编译期实测 4 列/2×2/4 行切换并保障 `\dfrac` 纵向间距；以 `\AtBeginDocument` + `\symbfit`（数字 `\symbf`）恢复粗斜体向量；首页 `\thispagestyle{plain}` 去重页眉；`\hspace{0.3em}` 修复 `xeCJK` 填空横线与 `【答案】` 粘连；将学生解答留白纳入不可拆 `minipage` 防止跨页吞空；在 `math-typography.ts` 与 `exam-validation.ts` 补齐段中句号空格、行内小问号、漏问答案阻断及单选 A/B/C/D 均衡警告。
- **后果**：新增 `tests/stage23-claude-stream-progress-and-exam-engine-v010.test.ts`，全量 `115/115` 测项、`typecheck`、8 页高三模拟卷视觉 QA（`VERDICT: PASS`）与 `/Applications/Vatra.app v0.0.10` 实机检查闭环通过；全仓保持 `.ts/.tsx <= 1,250` 行、`.css <= 1,500` 行及 `src/renderer/**` 零 `\u00b7`。

## ADR-013：右侧辅助工作台对齐 Codex 并与右上悬浮进度解耦 + 左侧反重力轮次导轨（v0.0.11）
- **背景**：v0.0.10 上线后反馈两项布局冗余与视觉打磨需求：① 停靠式「辅助工作台」内置常驻「进度」页签，与顶栏右上浮动「进度 / 本次会话中已使用」单卡功能重复，且共享单一 `workbenchOpen` + `"plan"` 默认标签导致 `⌘B` 快捷键可能弹出浮动进度；② 对话轮次历史导航圆点位于右侧易与滚动条及右上浮窗邻近，悬浮提示带有机械 `"第 N 轮 "` 前缀，且辅助工作台「改动」页签的 Git Diff 尚为裸 `<pre>`、无 Git 仓库的会话无法在工作台审阅工具调用差异。
- **决策**：
  1. 在 `App.tsx` 与 `TopbarWorkspaceControl.tsx` 拆出独立 `progressOpen` 状态并将 `workbenchTab` 默认切至 `"diff"`，通过状态互斥使右上浮动进度与右侧停靠工作台彼此自动收起；抽出 `toDraftSelection` 保持 `App.tsx` 低于 `1,250` 行门禁。
  2. 将 `WorkbenchPanel.tsx` 与 `07-codex-workbench.css` 重构为 Codex 桌面版扁平 `48px` 细线顶栏与统一下划线四主标签（`改动 / 预览 / 画板 / 进程`，仅存在待批 `/plan` 或显式打开查看时按需展示 `方案`），多产物芯片条改用 `flex-wrap: wrap` 与 `HoverScrollLabel` `22px` 渐隐防汉字腰斩，均衡双版翻页栏并提升代码块按钮对比度。
  3. 升级 `parseUnifiedDiffPatch` / `countUnifiedDiffStats`（过滤 Git 文件头、保留真实代码删除行、兼容无 hunk 补丁）及 `WorkbenchDiffPane`（`未提交改动 / 回合快照 / 安全沙盒` 范围栏、汇集未建检查点的工具改动 `diffPatch`、全部使用红绿高亮 `<UnifiedDiffView>` 及底部回车提交条）。
  4. 将 `MessageList.tsx` `.v-turn-rail` 移至主对话区左侧（`left: 10px`、`userTurns.length >= 2` 触发，有导轨时 `padding-left: 38px` 避让正文列表圆点），去除 `"第 N 轮 "` 前缀并将悬停气泡向右弹出对齐 Antigravity 圆角描边阴影卡片。
- **后果**：新增 `tests/stage24-codex-workbench-and-turn-rail.test.ts`，全量 `npm run typecheck`、`118/118` 单测及两轮 `/Applications/Vatra.app` 实机截图审计（`VERDICT: PASS`）通过并正式发布 `v0.0.11`。

## 待用户 `/grill-me` 最终拍板的发布决策
1. GitHub 仓库 `Viniper-Chu/vatra` 可见性：`Public`（推荐，支持免令牌更新检测）vs `Private`。
2. 本机默认连接预设（`18080` Qwen4 / `18765` 数研桥）面向 GitHub 外部用户的初始呈现方式。
3. 正式退役 `/Applications/Viniper.app` 与旧 `/Applications/Vatre.app` 预览包（保留用户数据目录）、重签覆盖安装 `/Applications/Vatra.app v0.0.1` 及推送发布 GitHub `v0.0.1` Release 的最终确认。

## ADR-014：错误文案单一实现（Round 2）
- **决策**：`src/shared/errors.ts#errorMessage(err, fallback?)` 是 `catch` 值 → 展示文案的唯一实现；手写 `x instanceof Error ? x.message : …` 由治理门禁拒绝。
- **Deletion Test**：删除该函数会让 50 处调用方各自复制同一三元表达式（且 fallback 语义不一），复杂性扩散，故保留。

## ADR-015：RPC 路由由巨型 switch 改为类型完备的领域处理表（Round 2）
- **背景**：`rpc-router.ts` 为 1,232 行、81 个 `case` 的单一 switch，每个分支各带 `params as …` 与 `as VatraRpcMap[M]["result"]` 两处强转（共约 160 处），类型系统无法校验单个处理器的入参/返回与契约一致；新增方法须改动巨石文件，多 Agent 并行开发必冲突。
- **决策**：
  - `src/backend/rpc/context.ts` 定义 `RpcContext`、`RpcHandler<M>` 与 `RpcHandlerTable = { [M in RpcMethod]: RpcHandler<M> }`；
  - 处理器按领域分布在 `rpc/config|session|chat|extension|workspace-handlers.ts`（`satisfies Partial<RpcHandlerTable>` 获得逐方法上下文类型），共用的模型选择校验在 `rpc/model-selection.ts`；
  - `rpc-router.ts` 仅是组合根：合并为 `RPC_HANDLERS: RpcHandlerTable`（漏写即编译错误）、启动时断言领域表无重复键、`dispatchRpc` 查表分发。对外 `dispatchRpc` 签名不变。
- **结果**：0 处结果强转；契约一致性由类型系统 + `parity-contract` 运行时比对 `Object.keys(RPC_HANDLERS)` 与 `RPC_METHODS` 双重保证（替换原先的源码文本 `case "x":` 匹配）。
- **新增 RPC 的唯一路径**：`rpc-contract.ts` 声明 → 对应领域 `rpc/*-handlers.ts` 实现 → 前端 `callRpc`。

## ADR-016：工具展示分类与文件变更推导单源化（Round 2）
- **背景**：「哪些工具算文件改写 / 检索 / 命令 / 会话协作 / 隐藏编排」在 `turn-stream-split`、`InterleavedTurnStream`、`ToolCallsTimeline`、`WorkbenchProgressPane`、`MessageList` 等 10 余处以 `new Set([...])` 或 `name === "a" || name === "b"` 各自定义；`HIDDEN_ORCHESTRATION_TOOLS` / `RAW_ACTION_TARGETS` 还错放在 `path-utils`。同时「本轮改了哪些文件」（检查点 + 已完成改写调用合并、路径与动作推导）在 5 个组件各写一遍。新增一个检索/改写工具需要同步修改 8+ 文件。
- **决策**：
  - `src/shared/tool-taxonomy.ts`：`FILE_MUTATE / SEARCH / EXPLORATION / WEB / SHELL / SESSION / HIDDEN_ORCHESTRATION_TOOLS` 与 `RAW_ACTION_TARGETS`，成员以 `AgentToolName` 约束（拼错即编译失败）。只表达「类别」；单一工具的专属渲染仍直接比较名称，不强行归类（避免合并语义不同的概念，如含/不含联网的检索）。
  - `src/shared/file-changes.ts`：`mutatedFilePath` / `mutationAction` / `collectChangedFiles`，复审栏、进度卡、工作台计数、交付卡片去重统一调用；`WorkbenchDiffPane` 的「检查点未覆盖的工具调用逐条累加」是不同语义，只复用前两个原语。
- **防回归**：治理门禁拒绝在别处重新定义上述集合、手写改写动作/路径推导；`tests/shared-file-changes.test.ts` 固化合并语义。

## ADR-017：测试入口与宿主依赖门控（Round 2）
- **背景**：`npm test` 先跑完整 `build`（vite + 依赖 swift/iconutil 的图标生成），非 macOS 主机无法运行测试；编译产物目录从不清理，删除或改名的测试仍会以陈旧 JS 执行；15 项用例依赖 pymupdf / SymPy / XeLaTeX / Chrome，缺依赖时直接失败，使「全绿」不可作为门禁。
- **决策**：
  - `scripts/run-tests.mjs` 为唯一测试入口：清理 → `tsc` 后端 + 测试 → `node --test`；渲染层由 `typecheck` 覆盖，完整构建由 `npm run verify` 串联。
  - `tests/helpers/host-capabilities.ts#requireHost(...)` 以产品自身的 `resolvePythonBinary` / `resolveXelatexBinary` / `resolveChromeBinary` 探测，缺依赖时 `skip` 并写明原因；依赖齐全的作者本机照常执行全部用例。
  - `.github/workflows/ci.yml` 在 macOS 上执行 `npm run verify`。
- **约束**：新增依赖外部工具链的用例必须使用 `requireHost`，不得在缺依赖时失败。

## ADR-018：无工具单步补全单源化（Round 2）
- **背景**：上下文压缩、多智能体交叉审查、提示词链/评估优化环各自手写「合成 user 消息 → `adapter.stream` → 累积正文/思考/用量 → 记账」，用量记账字段不一致（交叉审查漏记缓存命中 token）。
- **决策**：`src/backend/runtime/single-shot-completion.ts` 提供 `runSingleShotCompletion` 与 `recordSingleShotUsage`；三处调用方迁移。压缩仍不传本地策略、仍不记账（行为不变）；交叉审查开始记录 `cacheReadTokens`；压缩在超时中断时统一回落到确定性离线摘要。
- **防回归**：门禁限定只有多步工具循环（`turn-runner` / `subagent-runner` / `blind-verifier`）与该模块可直接调用 `adapter.stream`。

## ADR-019：死代码清除与最小公开接口门禁（Round 2）
- **背景**：多轮 UI 迭代后，旧时间线组件（`ToolCallsBlock`、`ThinkingBlock`）、整套 `AgentPatternTrace` 视图与 `CheckpointDiffModal` 已无任何挂载点却仍保留；另有约 90 个仅在本文件内部使用的符号被 `export`，使模块公开面远大于真实契约，Agent 难以判断哪些是可依赖接口。
- **决策**：删除全部零引用声明（含级联失效的私有辅助与导入），并将仅内部使用的符号去掉 `export`。`src/shared/protocol/**` 作为前后端契约词汇表整体保留导出。
- **防回归**：`architecture-governance` 新增「最小公开接口门禁」：任何导出符号必须在其它源文件或测试中被引用，否则失败并提示「删除或去掉 export」。

## ADR-020：后台模型调用统一为 `runtime/model-step`（Round 2，扩展 ADR-018）
- **背景**：子智能体与盲算复核两个多步工具循环各自手写「驱动厂商流 → 收集正文/思考/工具调用/回放签名/用量」与逐字相同的用量累计和记账代码。
- **决策**：`single-shot-completion.ts` 更名并扩展为 `runtime/model-step.ts`：`collectModelStep`（可选 onReasoning/onText 钩子供进度推送）、`UsageTally`（输入/缓存取最近、输出/思考累加并估算缺失）、`recordUsage`、`runSingleShotCompletion`、`recordSingleShotUsage`。子智能体保留自己的瞬时故障重试编排；盲算复核经钩子保留实时进度。
- **边界**：主对话 `turn-runner` 需要逐事件向界面推流、处理工具参数流式预告与断流续写，保持独立；门禁仅允许它与 `model-step` 直接调用 `adapter.stream`。

## ADR-021：外部进程收集统一为 `python-runner` 内部 `runCollected`（Round 2）
- **背景**：`runXelatex` 与 `runPythonJson` 各自手写 spawn → 超时/中断 SIGTERM → 一次性结算 → 收集输出的同一套逻辑；两份拷贝共有两个潜伏缺陷：signal 已中断时 `finish()` 在 `const timer` 声明前读取它（TDZ → Promise 以 ReferenceError 拒绝），且提前返回导致子进程 `error` 事件无监听（缺失二进制时进程级未捕获异常）。
- **决策**：文件内私有 `runCollected` 返回判别联合（exit / timeout / aborted / spawn-error / stdin-error），两个公开函数只负责各自的错误文案与输出解释；已中断时不再启动子进程。对外文案与返回形状不变。
- **护栏**：`tests/python-runner-abort.test.ts` 覆盖预中断路径。
- **未合并**：`workspace-edit-exec` 的 Shell 执行（流式推送、进程组查杀、排空计时）与 `job-manager` 后台任务语义不同，保持独立。

## ADR-022：多阶段智能体循环的公共步骤决策下沉（Round 2）
- **背景**：`turn-modes`（默认 / 规划 / 追问 / 目标）与 `dual-model-turn`（规划 / 执行）共 6 个阶段循环，各自复制「无工具调用后的续写催促链」与「轮内上下文压缩 → 替换片段 → 可选续写催促」（12 处、每处约 20 行）。
- **决策**：`step-checklist.pickNoToolCallNudge` 只做决策（返回催促文案与应递增的计数），`runtime-helpers.compactPhaseInFlight` 只做压缩与片段替换（返回新历史或 null）。各阶段保留自己的计数器、续写文案、`maybeFlush` 与 `continue/break` 控制流——这些是阶段语义差异，不再抽象。
- **护栏**：`ctx.compactInFlightIfNeeded` 只允许在 `runtime-helpers.ts` 内调用（治理门禁）；催促优先级/开关/计数上限有单测。
- **未合并**：6 个阶段循环本体（工具集、退出条件、计划发布、交接）语义不同，不合并为通用循环引擎——Deletion Test 下通用引擎会把差异变成大量配置参数，复杂度不降反升。

## ADR-023：对话正文增量更新、产物延后展示与内置浏览器边界（v0.1.1）
- **正文渲染**：流式期间每次整段重写 `innerHTML` 会重建全部 `<img>`，造成闪烁。改由 `MarkdownView` + `dom-morph` 只改动变化的节点，同一 `data-img-key` 的图片保留原节点。门禁：对话组件不得直接使用 `dangerouslySetInnerHTML`。
- **产物时机**：`artifact-visibility` 是唯一判定，本轮回答仍在输出时不展示、不自动展开工作台；方案需要用户审批，不受此限。
- **内置浏览器**：采用 `<webview>`，安全配置只在 `browser-guest.ts`：独立会话分区、无预加载脚本、无 Node、强制沙盒，地址经 `browser-url` 白名单校验，弹窗在面板内打开，系统权限默认拒绝。
- **内置准则**：`skills/AGENT.md` 随应用分发，以 `builtin` 作用域最先注入；用户级与项目级规则在其后，冲突时以更具体的为准。

## ADR-024：默认模型组合同步与数据库事务单源化（Round 3）
- **背景**：切换默认组合时，后端只改 `combo_id`，界面却显示新组合，实际仍用旧模型执行；关闭双模型后 `combo_id` 残留。两端各写一套同步规则。事务另有 6 份 BEGIN/COMMIT 拷贝，设置与组合的多步写入没有事务。
- **决策**：`defaultModelSessionPatch` 是唯一规则，后端与界面共用；`db/transaction.inTransaction` 是唯一事务入口（合并 `arch/round3-carbon` 后升级为 `WeakMap` 深度 + `SAVEPOINT` 可重入并保留原始异常）。RPC 参数类型一律由 `RpcParams<M>` 派生。
- **防回归**：`tests/default-model-sync.test.ts`；门禁拒绝手写 RPC 参数形状与 BEGIN。

## ADR-025：文件地址、开关控件与样式声明唯一（Round 3）
- **背景**：`file://` 有两份拼接，均不编码 `#`、`?`，此类文件名的预览会被截断；`.v-switch` 有两套互相冲突的定义，滑块超出轨道 4px；残留的 620px 上限使工作台无法按 0.1.1 的设计拖宽。
- **决策**：`shared/file-url`、`components/Switch` 为唯一实现；同一顶层选择器在全部样式表中只声明一次。
- **防回归**：对应四条门禁。

## ADR-026：执行目标只决定一次（Round 3）
- **背景**：`SessionExecutionTarget.connection` 在双模型时已是执行模型，仍另传恒等的 `executor*` 三元组，下游 4 处再按 `dualModelEnabled` 选一次。
- **决策**：删除该三元组；执行目标直接携带 `modelId`、`reasoningEffort`。规划者身份（plan / grill / 盲算）语义不同，仍由各自读取 `planner*`。
- **附带**：中断检查统一为原生 `signal.throwIfAborted()`；MCP 工具清单由 stdio 与 HTTP 共用一个解析函数。
- **未合并**：六个阶段循环（见 ADR-022）、迁移 SQL 快照、各厂商编码前的局部变量。

## ADR-027：内置技能锚点与 `<webview>` 全链路安全隔离（Round 3，`arch/round3-carbon` R3-1 / R3-3）
- **背景**：内置技能目录与规则加载顺序缺少统一锚点；`<webview>` 仍可能受拖拽导航、下载、不安全内容及 `preload` 属性注入影响；工具默认写入路径、`session-mcp` 调用方标识、数研桥及更新器重定向存在边界缝隙。
- **决策**：新增 `resolveBundledSkillsDir()` 锚定随包技能并确保 `builtin` 规则先于项目规则注入；收紧 `MEMORY_ENTRY_TYPES` 为 `as const`；在主进程补齐 `<webview>` 三事件导航守卫、分区配置（`allowRunningInsecureContent=false`、`navigateOnDragDrop=false`、`will-download` 取消、删除 `preload`/`preloadURL`）与 `isWebUrl` 校验。补齐默认办公写入目标、`isCredentialSecretPath`（含产物目录、`runtime-endpoint.json`、`vatra.sqlite*`）、CDP `Network.setBlockedURLs`（`file://*` / `0.0.0.0` / `ws://` / `wss://` 与排除本地端口）、`job_start` `cwd` 提权、`session-mcp` 严格信任请求头 `callerSessionId` 与 `vatra-app-tools` 开关、数研桥修复与更新器 `spawnSync` stderr `TeamIdentifier` / 重定向 cancel / 体积 / 暂存包清理校验。
- **后果**：新增 `tests/round3-security-boundaries.test.ts` 与 `isWebUrl` / 裸重导出防回归门禁，统一 LCS `computeLineDelta` 至 `src/shared/unified-diff.ts`（R3-2）。

## ADR-028：同步会话互斥锁、可取消盲算复核与状态补丁守卫（Round 3，`arch/round3-carbon` R3-4 / R3-8）
- **背景**：异步启动、恢复、重发、编辑重发与压缩操作在首个 `await` 前缺少同步互斥占位，可能并行触发双回合；`blind-verifier` 并发取消与写回存在 5 处竞态；渲染层异步返回直接覆写会话列表易发生乱序回滚。
- **决策**：在 `RunManager` 增设同步 `claimingSessions` 集合并在 `activeRuns.delete` 做引用身份校验，`checkpoints.restore` / `connections.delete` 增加运行态保护，`server.ts` 对超限请求体返回 `400` + `Connection: close`；`blind-verifier` 改为可取消 `Map<string, { sessionId; controller }>` 并在 `dispose()` 时中止；前端 `session-stream-reducer.ts` 新增 `patchActiveSession` 并引入 `sessionLoadSeqRef`、`gitStatusSeqRef`、`gitDiffSeqRef` 及按会话隔离的 `heldArtifactBySessionRef`。
- **后果**：新增 `tests/round3-runtime-invariants.test.ts` 与 `tests/round3-frontend-state.test.ts`，杜绝并发竞态与过期响应覆盖。

## ADR-029：SQLite 可重入事务、仓储收口与记忆纯读化（Round 3，`arch/round3-carbon` R3-5）
- **背景**：`telemetry-store.ts` 散落在 `db/` 外，嵌套事务缺少 `SAVEPOINT` 保护，`deleteSession` / `deleteProject` 未包事务；记忆检索与构建夹带写入副作用；子进程与会话清理在异常路径上易留孤儿资源。
- **决策**：合并增强 `src/backend/db/transaction.ts`（`WeakMap` 深度 + `SAVEPOINT` 可重入 `inTransaction`），将 `telemetry-store.ts` 迁为 `src/backend/db/telemetry-repo.ts` 并删除旧文件；设置 `PRAGMA busy_timeout = 5000` 并抽取 `safeJsonParseArray` 到 `src/shared/path-utils.ts`；把 `listMemoryEntriesForScope` / `buildMemoryContextPrompt` 改为纯只读函数；为 `python-runner` / `voice-transcribe` / `workspace-edit-exec` / `mcp-client` 统一补齐 `stdin` EPIPE 处理与 `1200ms` `.unref()` `SIGKILL` 升级，并在 `sessions.delete` 调用 `RunManager.cleanupSessionResources`（含孤立附件清理）。
- **后果**：新增 SQLite 仓边界门禁与 `tests/round3-storage-and-lifecycle.test.ts`。

## ADR-030：多步工具闭合、双模型统一轨迹与思考/错误单源化（Round 3，`arch/round3-carbon` R3-4 / R3-6）
- **背景**：双模型规划/执行/重规划的步骤记录各自维护；历史尾文回注在流式多步工具循环期间误触发导致实时阶段异常；思考档位回退、离线错误文案与 SVG/DOCX Python 模板存在多套副本。
- **决策**：`dual-model-turn.ts` 在规划、执行与重规划全流程共用单一 `allSteps` 累积器；`resolveHistoricalStepTrailingText` 仅在 `msg.status !== "streaming"` 且存在后续 `user` 消息时启用；将 `formatConnectionError` 移至 `providers/types.ts`、全部回退改用 `nearestSupportedEffort`、`UsageTally.addStep` 纳入 `estReason`、Gemini `outputTokens` 计入 `reasoningTokens`；抽离 `src/backend/svg-dash-py.ts`、`src/backend/minimal-docx-py.ts` 与 `scripts/lib/macos-meta.mjs` 并修复 `office-markdown.ts` / `tex-escape.ts`。
- **后果**：新增档位回退、离线提示与 SVG/DOCX 模板单源门禁及 `tests/round3-tex-and-scripts.test.ts`。

## ADR-031：`<MarkdownView>` 单一富文本入口与混合图文键控复用（Round 3，`arch/round3-carbon` R3-7 / R3-10）
- **背景**：渲染层仍存在 10 处原始 Markdown `dangerouslySetInnerHTML`，代码块按钮在 DOM 属性上附带完整源码；图片与正文混排在同一段落时会产出 `<p><figure>` 并在流式重绘时卸载图片节点；同 URL 重复图片在 morph 中会被搬走。
- **决策**：将全站 10 处富文本输出统一迁至 `<MarkdownView>`（内置 `[data-code-action="copy"]` 事件委托、定时器防抖与 `.then` 复制反馈）；`markdown.ts` 将混排段落拆分为 `<div class="v-ans-figs">` 与 `<p>`，代码按钮改用无源码属性 `data-code-action`；`dom-morph.ts` 按 `nodeImgKey` 跨下标原地 FIFO（`Map<string, Node[]>`）复用图片节点。
- **后果**：将富文本单入口门禁扩至全渲染层并覆盖混合段落与代码属性断言。

## ADR-032：CSS 令牌闭合、`useModalStackEscape` 弹窗栈与三项 CSS 架构门禁（Round 3，`arch/round3-carbon` R3-8 / R3-9 / R3-10）
- **背景**：嵌套弹窗会因全局 Escape 监听重复关闭，点击拖拽易误触背景退出；CSS 存在未定义令牌、13 处跨文件重复顶层选择器、降动效枚举错配及缺失降透明度/高对比度适配；相对时间时钟与字节格式化存在重复实现。
- **决策**：新建 `src/renderer/components/ModalBackdrop.tsx` 并导出共享 `useModalStackEscape`（仅栈顶响应 Escape，不可关闭时阻断穿透，接入 `CommandPalette` 与 `MessageList` 图片灯箱及全部 4 个弹窗）；新建 `src/renderer/lib/relative-clock.ts`、`src/renderer/lib/use-copy-feedback.ts` 与 `formatByteSize`；收敛主题令牌至 `01-tokens-layout-chat.css`（修复 `html[data-reduce-motion="off"]` 与 `DerivativeFieldCanvas`、100% 补齐 `backdrop-filter` 降透明度适配及 `prefers-contrast: more` 边线）。
- **后果**：在 `tests/architecture-governance.test.ts` 新增 3 项 CSS 架构门禁（令牌 `01` 单源闭合与 `02..07` 自定义属性白名单、括号感知零跨文件重复顶层选择器、`prefers-reduced-transparency: reduce` 精确选择器覆盖）。

## ADR-033：落实 `P-15`–`P-20` 产品与安全策略决定（2026-12-26）
- **`P-15`（保留同步）**：修改默认双模型设置继续通过 `defaultModelSessionPatch` 同步现有会话（保持 `default-model-sync.test.ts` 与 `stage2b` 契约）。
- **`P-16`（收紧审批）**：`sessionMcpEscalates` 对 `send_session_message` 校验归一化后的 `effectiveWorkspaceDir`；跨工作区投递（含一侧为空）一律升级为 `sensitive` 审批。
- **`P-17`（收紧审批）**：无人值守定时会话调用有副作用的 `browser_automate`（除 `snapshot`/`close` 外）一律升为 `sensitive` 须人工审批，交互式 `auto` 会话保持不变。
- **`P-18`（按会话隔离 + 严格 CSP）**：保持 `img-src 'self' data:` 防外链跟踪像素；`useBrowserPanel` 改为按 `sessionKey` 独立保存 `BrowserRequest` 并提供 `closeBrowserPage` / `clearSessionBrowser`，`WorkbenchBrowserPane` 切换会话或关闭时重置 `<webview>`（`key={sessionKey}`）并新增「关闭当前页」按钮。
- **`P-19`（事务内自动重绑）**：`VatraDatabase.deleteConnection` 在 `inTransaction` 内将所有引用该连接的 `sessions`、`model_combos` 与 `settings` 自动重绑到剩余首选已启用连接（档位经 `nearestSupportedEffort` 夹取），前端删除后立即经 `bootstrap.load` 同步缓存。
- **`P-20`（精简底部入口）**：保留浅色画布 `#FCFDFF`，移除 `Composer` 右下角冗余 `⌘K` 文本按钮（侧栏搜索入口与全局 `⌘K` 快捷键保留）。

> 项目进展持续同步至 Obsidian 主条目 `知识笔记/项目/Vatra.md`。
