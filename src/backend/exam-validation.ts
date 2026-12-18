export interface MathHandoutQuestionInput {
  type: "single_choice" | "multi_choice" | "fill" | "solution";
  score?: number;
  stem: string;
  options?: string[];
  answer: string;
  analysis: string;
  stepScores?: string[];
  figurePath?: string;
  teacherFigurePath?: string;
  answerLines?: number;
}

export interface MathHandoutSectionInput {
  title: string;
  questions: MathHandoutQuestionInput[];
}

/** 2024 新课标全国卷数学题型与分值蓝图：校验器、工具说明与工作流提示的唯一来源。 */
const distribution = [
  ["single_choice", [5, 5, 5, 5, 5, 5, 5, 5]],
  ["multi_choice", [6, 6, 6]],
  ["fill", [5, 5, 5]],
  ["solution", [13, 15, 15, 17, 17]],
] as const;

const BLUEPRINT_QUESTIONS = distribution.reduce((n, [, scores]) => n + scores.length, 0);
const BLUEPRINT_TOTAL_SCORE = distribution.reduce((n, [, scores]) => n + scores.reduce((a, b) => a + b, 0), 0);

/** 题量与总分，如「共 19 题、150 分」。 */
export const NEW_CURRICULUM_TOTALS = `共 ${BLUEPRINT_QUESTIONS} 题、${BLUEPRINT_TOTAL_SCORE} 分`;
/** 简式结构，如「8+3+3+5、150 分」。 */
export const NEW_CURRICULUM_SHAPE = `${distribution.map(([, s]) => s.length).join("+")}、${BLUEPRINT_TOTAL_SCORE} 分`;
/** 逐题型展开，如「8 道单选×5、3 道多选×6、3 道填空×5、5 道解答(13/15/15/17/17)」。 */
export const NEW_CURRICULUM_BREAKDOWN = (() => {
  const label = { single_choice: "单选", multi_choice: "多选", fill: "填空", solution: "解答" } as const;
  return distribution
    .map(([kind, scores]) =>
      new Set(scores).size === 1
        ? `${scores.length} 道${label[kind]}×${scores[0]}`
        : `${scores.length} 道${label[kind]}(${scores.join("/")})`,
    )
    .join("、");
})();

export function validateExamSections(sections: MathHandoutSectionInput[], standard: boolean): string[] {
  const issues: string[] = [];
  const stems = new Set<string>();
  let number = 0;
  if (standard && sections.length !== distribution.length) issues.push("新课标全国卷需要单选、多选、填空、解答四大题。");
  for (const [index, section] of sections.entries()) {
    if (!Array.isArray(section?.questions) || !section.questions.length) {
      issues.push("第 " + (index + 1) + " 大题缺少试题。");
      continue;
    }
    const expected = standard ? distribution[index] : undefined;
    if (expected && section.questions.length !== expected[1].length) {
      issues.push("第 " + (index + 1) + " 大题应有 " + expected[1].length + " 题，收到 " + section.questions.length + " 题。");
    }
    for (const [pos, question] of section.questions.entries()) {
      const label = "第 " + (++number) + " 题";
      if (![question?.stem, question?.answer, question?.analysis].every(t => typeof t === "string" && t.trim())) {
        issues.push(label + "缺少题干、答案或解析。");
        continue;
      }
      if (!question.figurePath && /如图所示|如图[，,]|见下图|图中所示/u.test(question.stem)) {
        issues.push(label + "题干引用了图形，请提供题图或核实文字。");
      }
      if (!question.teacherFigurePath && !question.figurePath && /示意图如下|如下图|见下图|如图所示/u.test(question.analysis)) {
        issues.push(label + "解析引用了缺失的图形，请补充解析图或修正引用。");
      }
      const subNums = [...new Set([...question.stem.matchAll(/[（(]\s*(\d+)\s*[）)]/gu)].map(m => m[1]!))];
      if (subNums.includes("1") && subNums.includes("2")) {
        const missingAns = subNums.filter(n => !new RegExp(`[（(]\\s*${n}\\s*[）)]`, "u").test(question.answer));
        if (missingAns.length > 0) {
          issues.push(`${label}缺少第（${missingAns.join("）（")}）问答案，请逐问给出完整结论。`);
        }
      }
      if (!expected) continue;
      if (question.type !== expected[0] || question.score !== expected[1][pos]) issues.push(label + "题型或分值不符。");
      const stem = [question.stem, ...(Array.isArray(question.options) ? question.options : []), question.figurePath].join("|").replace(/\s/g, "");
      if (stems.has(stem)) issues.push(label + "与前题题干重复。");
      stems.add(stem);
      if (index <= 1) {
        const choices = question.options;
        if (!Array.isArray(choices) || choices.length !== 4 || choices.some(o => !String(o).trim())) {
          issues.push(label + "应有四个完整选项。");
        }
        const answer = question.answer.replace(/[\s$、,，.。]/gu, "").toUpperCase();
        if (!/^[A-D]+$/u.test(answer) || new Set(answer).size !== answer.length ||
            (index === 0 ? answer.length !== 1 : answer.length < 2)) issues.push(label + "答案与选择题类型不符。");
      }
    }
  }
  if (standard && number !== BLUEPRINT_QUESTIONS) {
    issues.push("共 " + number + " 题，目标为 " + BLUEPRINT_QUESTIONS + " 题、" + BLUEPRINT_TOTAL_SCORE + " 分。");
  }
  return issues;
}

export function collectExamWarnings(sections: MathHandoutSectionInput[], standard: boolean): string[] {
  const warnings: string[] = [];
  if (standard && sections[0]?.questions?.length === 8) {
    const counts: Record<string, number> = { A: 0, B: 0, C: 0, D: 0 };
    for (const q of sections[0].questions) {
      const letter = String(q.answer ?? "").replace(/[\s$、,，.。]/gu, "").toUpperCase();
      if (letter in counts) counts[letter]++;
    }
    const entries = Object.entries(counts);
    const hasZero = entries.some(([, c]) => c === 0);
    const hasOveruse = entries.some(([, c]) => c >= 5);
    if (hasZero || hasOveruse) {
      const summary = entries.map(([k, c]) => `${k}:${c}`).join(" ");
      warnings.push(`单选题选项分布失衡（${summary}），正式试卷应均衡分配 A/B/C/D。`);
    }
  }
  return warnings;
}
