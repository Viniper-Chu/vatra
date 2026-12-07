import type {
  ChatAttachment,
  ChatMessage,
  TurnRouteDecision,
  TurnRouteKind,
  WorkflowMode,
} from "../../shared/protocol";

export interface IntentRouteResult {
  decision: TurnRouteDecision;
  guidancePrompt: string;
}

const ROUTE_LABELS: Record<TurnRouteKind, string> = {
  direct_qa: "直接问答",
  math_reasoning: "数学推演",
  code_engineering: "代码工程",
  doc_publishing: "讲义与文档",
  research_multi: "综合调研",
  clarify_fallback: "澄清兜底",
};

const ROUTE_GUIDANCE: Record<TurnRouteKind, string> = {
  direct_qa:
    "[路由策略：直接问答] 若问题无需读写工作区或调用外部工具即可准确作答，请基于已有知识直接给出简洁准确的答案；仅在确有必要核实时再按需调用工具。",
  math_reasoning:
    "[路由策略：数学推演] 请严格梳理定义域、边界条件与分类讨论，关键导数/极值/根/积分结论优先调用 math_sympy_solve 符号验算；高严谨证明完成初稿后可调用 evaluate_and_optimize 做评估与优化。",
  code_engineering:
    "[路由策略：代码工程] 遵循先检索阅读后修改原则，保持最小局部改动并主动运行类型检查/测试命令验证结果；涉及多步拆解时先建立 update_steps 表单并标注关键前置依赖。",
  doc_publishing:
    "[路由策略：讲义与文档] 请严格区分学生版与教师版隔离规则，使用 math_doc_manage 或 office_document_tool 产出真实成品，并在正文中附带准确文件路径；长文/多阶段梳理可调用 run_prompt_chain 分阶段提取、生成与校验。",
  research_multi:
    "[路由策略：综合调研] 对相互独立的查证或检索子任务，可调用 delegate_subagents（含 planner/researcher/reviewer 等角色）并发协同并集成交叉审查结论，标注出处与尚存不确定项。",
  clarify_fallback:
    "[路由策略：澄清 / 兜底] 当前用户表述较简略或约束不足：若工作区内存在明显相关上下文请先只读查看；若仍存在关键目标或风险路径分歧，请先调用 ask_user_question 向用户澄清后再动手，切勿盲目猜改。",
};

const DOC_KEYWORDS_RE =
  /(?:讲义|试卷|双版|教师版|学生版|排版|数研桥|ocr|pdf|docx|pptx|xlsx|excel|word|幻灯片)/iu;
const MATH_KEYWORDS_RE =
  /(?:求导|导数|极值|最值|最大值|最小值|函数|单调|不等式|积分|方程|数列|向量|圆锥曲线|椭圆|双曲线|抛物线|立体几何|概率|期望|方差|定义域|值域|零点|sympy|\\boxed|\\frac|\\ln|\$\$|\$[^$\n]+\$)/iu;
const CODE_KEYWORDS_RE =
  /(?:代码|源码|函数|组件|重构|报错|编译|类型检查|单元测试|脚本|仓库|git|bug|tsx|typescript|python|shell|命令|接口|数据库|sqlite|electron|css)/iu;
const MULTI_RESEARCH_RE =
  /(?:调研|对比|系统梳理|全面排查|架构分析|多角度|分别分析|并行检索|交叉验证|综合报告)/iu;
const VAGUE_REQUEST_RE =
  /^(?:帮我(?:改|写|弄|做|看|处理)一下|处理一下|这个怎么弄|继续|怎么回事|弄好|优化一下)[。！!？?\s]*$/iu;
const CONTINUATION_REPLY_RE =
  /^(?:继续|接着(?:做|写|弄|跑|完成|生成)?|继续(?:完成|执行|生成)?|好(?:的)?|可以|行|按这个来|开始吧)[。！!？?\s]*$/iu;

export function classifyTurnIntent(opts: {
  userText: string;
  attachments?: ChatAttachment[];
  hasBoundWorkspace: boolean;
  workflowMode: WorkflowMode;
  hasPriorTurns?: boolean;
  priorRouteKind?: TurnRouteKind;
}): IntentRouteResult {
  const text = (opts.userText ?? "").trim();
  const hasAttachments = Boolean(opts.attachments && opts.attachments.length > 0);
  const compactLen = text.replace(/\s+/gu, "").length;

  let kind: TurnRouteKind = "direct_qa";
  let confidence = 0.86;
  let reason = "未检测到多步文档/工程/模糊风险信号，按常规直接问答与按需工具路径处理。";

  if (opts.workflowMode !== "grill" && opts.hasPriorTurns && CONTINUATION_REPLY_RE.test(text)) {
    kind =
      opts.priorRouteKind && opts.priorRouteKind !== "clarify_fallback"
        ? opts.priorRouteKind
        : opts.hasBoundWorkspace
          ? "code_engineering"
          : "direct_qa";
    confidence = 0.88;
    reason = "识别到多轮对话续跑指令，延续前序任务执行路径。";
  } else if (opts.workflowMode === "grill" || (!hasAttachments && compactLen <= 16 && VAGUE_REQUEST_RE.test(text))) {
    kind = "clarify_fallback";
    confidence = opts.workflowMode === "grill" ? 0.94 : 0.42;
    reason =
      opts.workflowMode === "grill"
        ? "显式处于 /grill-me 澄清模式，优先结构化对齐意图与边界。"
        : "指令过短且关键对象/目标不明确，置信度低于直出阈值，需先澄清或只读查探兜底。";
  } else if (
    DOC_KEYWORDS_RE.test(text) ||
    opts.attachments?.some((a) => a.kind === "pdf" || a.kind === "docx")
  ) {
    kind = "doc_publishing";
    confidence = 0.92;
    reason = "识别到讲义排版或办公文档任务关键词/附件，路由至文档与排版闭环路径。";
  } else if (MATH_KEYWORDS_RE.test(text)) {
    kind = "math_reasoning";
    confidence = 0.94;
    reason = "识别到数学公式、微积分/几何/代数关键字，路由至严谨推导与 SymPy 符号验算路径。";
  } else if (MULTI_RESEARCH_RE.test(text)) {
    kind = "research_multi";
    confidence = 0.88;
    reason = "识别到多角度排查/调研/梳理诉求，路由至多角色协同与调研汇总路径。";
  } else if (CODE_KEYWORDS_RE.test(text) || (opts.hasBoundWorkspace && compactLen > 12 && !/[？?]$/u.test(text))) {
    kind = "code_engineering";
    confidence = 0.9;
    reason = "识别到工程开发/脚本排障关键词或绑定工作区执行指令，路由至工程验证路径。";
  } else if (hasAttachments || compactLen > 60) {
    kind = "research_multi";
    confidence = 0.78;
    reason = "任务上下文较长或含多模态附件，路由至结构化检索与分步拆解路径。";
  }

  return {
    decision: {
      kind,
      label: ROUTE_LABELS[kind],
      confidence,
      reason,
    },
    guidancePrompt: ROUTE_GUIDANCE[kind],
  };
}

export function validateRoutedOutput(opts: {
  route: TurnRouteDecision;
  assistantMessage: ChatMessage;
  userText: string;
}): { valid: boolean; correctionPrompt?: string } {
  const { route, assistantMessage, userText } = opts;
  const trimmed = assistantMessage.content.trim();

  if (!trimmed && assistantMessage.toolCalls.length > 0) {
    return {
      valid: false,
      correctionPrompt:
        "[系统路由结果校验] 上述工具已执行完成但尚未向用户输出最终回答内容，请结合工具观测结果补全清晰结论。",
    };
  }

  if (
    route.kind === "doc_publishing" &&
    /(?:生成|制作|导出|写出).*(?:pdf|docx|pptx|xlsx|讲义|试卷)/iu.test(userText) &&
    assistantMessage.toolCalls.length === 0 &&
    !/失败|未配置|无法|权限/iu.test(trimmed)
  ) {
    return {
      valid: false,
      correctionPrompt:
        "[系统路由结果校验] 当前任务路由为「讲义与文档」，请务必调用 math_doc_manage 或 office_document_tool 生成真实文件，并在回答中附带文件路径或说明无法生成的原因。",
    };
  }

  return { valid: true };
}
