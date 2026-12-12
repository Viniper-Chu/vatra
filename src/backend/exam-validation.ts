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

const distribution = [
  ["single_choice", [5, 5, 5, 5, 5, 5, 5, 5]],
  ["multi_choice", [6, 6, 6]],
  ["fill", [5, 5, 5]],
  ["solution", [13, 15, 15, 17, 17]],
] as const;

export function validateExamSections(sections: MathHandoutSectionInput[], standard: boolean): string[] {
  const issues: string[] = [];
  const stems = new Set<string>();
  let number = 0;
  if (standard && sections.length !== 4) issues.push("新课标全国卷需要单选、多选、填空、解答四大题。");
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
  if (standard && number !== 19) issues.push("共 " + number + " 题，目标为 19 题、150 分。");
  return issues;
}
