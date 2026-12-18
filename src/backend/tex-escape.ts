const TEX_SPECIALS: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  "%": "\\%",
  $: "\\$",
  "&": "\\&",
  "#": "\\#",
  _: "\\_",
  "{": "\\{",
  "}": "\\}",
};

/**
 * 纯文本转义为 LaTeX 正文（唯一实现）。单遍替换，避免先替换反斜杠再转义其 `{}` 的连锁错误。
 */
export function escapeTexSpecialChars(plain: string): string {
  return plain.replace(/[\\~^%$&#_{}]/gu, (ch) => TEX_SPECIALS[ch]!);
}
