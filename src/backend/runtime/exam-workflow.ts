import type { ChatMessage } from "../../shared/protocol";
import type { ReasoningEffort } from "../../shared/model-presets";
import { safeJsonParseObj } from "../../shared/path-utils";

import { FILE_MUTATE_TOOLS } from "../../shared/tool-taxonomy";
import { NEW_CURRICULUM_BREAKDOWN, NEW_CURRICULUM_TOTALS } from "../exam-validation";
const PAPER = /组卷|命卷|出卷|试卷|模拟卷|高考.{0,6}(?:卷|套题)|卷子|高考.{0,4}命题/u;
const FOLLOW_UP = /^(?:继续|接着|再看|重做|重新|可是|不对)|题量|分值|题型|第?\s*\d+\s*题|[师生]版|页码/u;

export function isExamTurn(history: ChatMessage[]): boolean {
  const turns = history.filter(m => m.role === "user").map(m => m.content.trim());
  let text = turns.pop() ?? "";
  for (;;) {
    if (PAPER.test(text)) return !/(?:开发|调试|重构|修复).{0,16}(?:软件|agent|接口|程序|代码)/iu.test(text);
    if (!FOLLOW_UP.test(text) || !turns.length) return false;
    text = turns.pop()!;
  }
}

export const EXAM_GUIDANCE = [
  "[试卷工作流程] 先判定用户要核对、局部修正还是新制整卷。核对时先读原卷和已有产物，明确原来与现在各是什么，不凭印象反驳用户，不重复做整卷。",
  `先确定年份、地区、题型数量与总分。2024 新课标全国 I 卷数学整卷参考 ${NEW_CURRICULUM_BREAKDOWN}，${NEW_CURRICULUM_TOTALS}。其他卷型、指定题量以用户要求和对应原卷为准。`,
  "批量检索题库及原解，一次导出候选和出处。按题型去重、核对条件、选项、答案与图形；原题原解完整保留；新高考 8 道单选题的 A/B/C/D 选项应均衡分布（避免 0 次或 ≥5 次集中同一字母），多小问解答题的答案需逐问编号写出。",
  "涉及立体几何或函数配图时，用 math_generate_plot 的 solid_3d（传入 vertices 与 faces 数组）或图元生成高反差纯黑白印刷题图（学生图仅画题干已知顶点与几何轮廓，不含辅助线/红色结论点）；需要辅助线或建系示意时另绘 teacherFigurePath 仅放入教师版解析。",
  "工具可用时，师生卷优先用 math_doc_manage(action=compile_dual_handout, filePath=相对JSON路径)，符合上述整卷时指定 examProfile=new_curriculum_2024。原稿已存在则局部修改、只复查受影响部分和后续分页。",
  "一次批量核验分值、师生题干、学生隔离、答案、解析、配图、实际页脚、缺字和溢出。难题按需独立推导或用符号工具验算。仅修复有证据的问题，不额外编写说明文档；只报告实际检查和文件链接。未通过的检查必须明示。",
].join("\n");

export class ExamCheckpoint extends Error {}

export class ExamWorkflow {
  private requests = 0;
  private modelMs = 0;
  private reasoning = 0;
  private consecutiveOverruns = 0;

  next(message: ChatMessage, requested: ReasoningEffort) {
    if (this.requests >= 64 || this.modelMs >= 35 * 60_000 || this.reasoning >= 48_000 || this.consecutiveOverruns >= 2) {
      const remaining = message.taskSteps?.filter(s => s.status === "pending" || s.status === "in_progress").map(s => s.title);
      const files = [...new Set(message.toolCalls.filter(c => c.status === "completed" &&
        (FILE_MUTATE_TOOLS.has(c.name))).map(c => c.filePath).filter(Boolean))].slice(-4);
      throw new ExamCheckpoint([
        "本轮组卷已暂停，避免长时间反复推演。已保留执行记录，尚未确认整卷通过验收。",
        files.length ? "本轮已写入 " + files.join("、") : "",
        remaining?.length ? "待核验 " + remaining.join("、") : "仍需核对题目、答案和最终版面。",
        "可发送“继续”从现有文件接着核验。",
      ].filter(Boolean).join("\n\n"));
    }
    this.requests++;
    const last = message.toolCalls.at(-1);
    const checklist = message.taskSteps?.find(s => s.status === "in_progress")?.title ?? "";
    const proof = /验算|证明|推导|解题|数学复核/u.test(checklist) || last?.name === "math_sympy_solve";
    const compiled = last?.name === "math_doc_manage" &&
      safeJsonParseObj(last.argsJson).action === "compile_dual_handout" && last.status === "completed";
    const mechanical = last && ["read_file","list_files","search_text","web_search","web_fetch","code_intelligence","search_question_bank"].includes(last.name);
    const pressure = this.requests >= 40 || this.reasoning >= 30_000 || this.modelMs >= 22 * 60_000;
    const brief = !proof && (mechanical || pressure || Boolean(this.consecutiveOverruns));
    const effort = requested === "off" || requested === "minimal" ? requested :
      brief ? "low" : !proof && (requested === "xhigh" || requested === "max") ? "high" : requested;
    const hint = pressure ? "优先完成缺失的验收。若无法完成，说明缺口和已保存的文件，不要继续探索无关细节。" :
      compiled ? "双版已经编译。核对检查结果和版面后交付，不重复编译未修改的文件。" :
      mechanical ? "复用已读取的证据，下一步批量处理。不要重复浏览相同文件或搜索相似问句。" : "";
    return { effort, hint, reasoningLimit: proof ? 6144 : brief ? 1536 : 3072 };
  }

  record(ms: number, tokens: number, overrun: boolean) {
    this.modelMs += ms;
    this.reasoning += tokens;
    this.consecutiveOverruns = overrun ? this.consecutiveOverruns + 1 : 0;
  }
}
