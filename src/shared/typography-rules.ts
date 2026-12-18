/**
 * 数学排版修正规则的唯一清单：后端按 id 计数，工作台按此显示中文标签。
 * 新增规则只需在此登记，后端计数键受类型约束，不会出现无标签的裸 id。
 */
const TYPOGRAPHY_RULE_LABELS = {
  upright_log_operator: "直立对数算子",
  glued_factor_log: "粘连对数修正",
  complex_isin_fix: "复数符号归一",
  upright_math_func: "正体函数名",
  parallel_double_slash: "平行双斜杠",
  stacked_fraction: "上下分式",
  blank_underline_unified: "填空下划线",
  choice_parens_aligned: "选括对齐题尾",
  choice_parens_moved_off_ref: "选括移回题干",
  choice_parens_unified: "选括统一全角",
  orphan_display_punct_fixed: "行间标点修正",
  section_parens_fullwidth: "大题全角括号",
  score_prefix_unified: "分值统一格式",
  subquestion_parens_unified: "小题序号括弧",
  prose_solid_period: "题号实心句点",
} as const;

export type TypographyRuleId = keyof typeof TYPOGRAPHY_RULE_LABELS;

/** 规则 id 的显示标签；历史数据中的未知 id 原样显示。 */
export function typographyRuleLabel(id: string): string {
  return (TYPOGRAPHY_RULE_LABELS as Record<string, string>)[id] ?? id;
}
