import hljs from "highlight.js";
import katex from "katex";
import MarkdownIt from "markdown-it";

type MdInstance = InstanceType<typeof MarkdownIt>;
type InlineRule = Parameters<MdInstance["inline"]["ruler"]["before"]>[2];
type StateInline = Parameters<InlineRule>[0];
type BlockRule = Parameters<MdInstance["block"]["ruler"]["before"]>[2];
type StateBlock = Parameters<BlockRule>[0];
type RenderRule = NonNullable<MdInstance["renderer"]["rules"][string]>;
type TokenList = Parameters<RenderRule>[0];

function escapeAttr(val: string): string {
  return val
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function escapeHtml(val: string): string {
  return val
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function renderLatex(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: false,
      strict: false,
    });
  } catch {
    return `<code class="v-katex-fallback">${escapeHtml(tex)}</code>`;
  }
}

function inlineMathRule(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;

  // 支持 \( ... \)
  if (src[pos] === "\\" && src[pos + 1] === "(") {
    const close = src.indexOf("\\)", pos + 2);
    if (close < 0) return false;
    if (!silent) {
      const token = state.push("math_inline", "math", 0);
      token.content = src.slice(pos + 2, close);
    }
    state.pos = close + 2;
    return true;
  }

  // 支持 $...$，排除货币符号如 "$100"
  if (src[pos] !== "$") return false;
  if (src[pos + 1] === "$") return false;
  const nextChar = src[pos + 1];
  if (!nextChar || /\s/u.test(nextChar)) return false;

  let cur = pos + 1;
  while (cur < state.posMax) {
    if (src[cur] === "\\") {
      cur += 2;
      continue;
    }
    if (src[cur] === "$") {
      const prev = src[cur - 1];
      const after = src[cur + 1];
      if (prev && !/\s/u.test(prev) && (!after || !/\d/u.test(after))) {
        const inner = src.slice(pos + 1, cur);
        if (!inner.includes("\n")) {
          if (!silent) {
            const token = state.push("math_inline", "math", 0);
            token.content = inner;
          }
          state.pos = cur + 1;
          return true;
        }
      }
    }
    cur++;
  }
  return false;
}

function blockMathRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const startPos = state.bMarks[startLine] + state.tShift[startLine];
  const maxPos = state.eMarks[startLine];
  const firstLine = state.src.slice(startPos, maxPos).trim();

  let openDelim: "$$" | "\\[" | null = null;
  let closeDelim: "$$" | "\\]" | null = null;
  if (firstLine.startsWith("$$")) {
    openDelim = "$$";
    closeDelim = "$$";
  } else if (firstLine.startsWith("\\[")) {
    openDelim = "\\[";
    closeDelim = "\\]";
  }
  if (!openDelim || !closeDelim) return false;

  // 单行闭合情形
  const afterOpen = firstLine.slice(openDelim.length);
  const singleCloseIdx = afterOpen.indexOf(closeDelim);
  if (singleCloseIdx >= 0 && afterOpen.slice(singleCloseIdx + closeDelim.length).trim() === "") {
    if (silent) return true;
    const token = state.push("math_block", "math", 0);
    token.block = true;
    token.content = afterOpen.slice(0, singleCloseIdx);
    token.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  }

  let nextLine = startLine + 1;
  let foundClose = false;
  while (nextLine < endLine) {
    const ls = state.bMarks[nextLine] + state.tShift[nextLine];
    const le = state.eMarks[nextLine];
    const lineText = state.src.slice(ls, le).trim();
    if (lineText.endsWith(closeDelim)) {
      foundClose = true;
      break;
    }
    nextLine++;
  }
  if (!foundClose) return false;
  if (silent) return true;

  const lines: string[] = [];
  if (afterOpen.trim()) lines.push(afterOpen);
  for (let i = startLine + 1; i < nextLine; i++) {
    lines.push(state.src.slice(state.bMarks[i], state.eMarks[i]));
  }
  const lastRaw = state.src.slice(state.bMarks[nextLine] + state.tShift[nextLine], state.eMarks[nextLine]).trim();
  const beforeClose = lastRaw.slice(0, lastRaw.length - closeDelim.length).trim();
  if (beforeClose) lines.push(beforeClose);

  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content = lines.join("\n");
  token.map = [startLine, nextLine + 1];
  state.line = nextLine + 1;
  return true;
}

const COPY_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const WORKBENCH_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.6"/><path d="M14 4.7v14.6M7.5 12h4M9.8 9.7 12.1 12l-2.3 2.3"/></svg>';

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

md.inline.ruler.before("escape", "math_inline", inlineMathRule);
md.block.ruler.before("fence", "math_block", blockMathRule, { alt: ["paragraph", "reference", "blockquote", "list"] });

md.renderer.rules.math_inline = (tokens: TokenList, idx: number) => renderLatex(tokens[idx].content, false);
md.renderer.rules.math_block = (tokens: TokenList, idx: number) =>
  `<div class="katex-display">${renderLatex(tokens[idx].content, true)}</div>`;

md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  tokens[idx].attrSet("target", "_blank");
  tokens[idx].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const info = token.info.trim().split(/\s+/u)[0] || "";
  const rawCode = token.content;
  let highlighted: string;
  if (info && hljs.getLanguage(info)) {
    highlighted = hljs.highlight(rawCode, { language: info, ignoreIllegals: true }).value;
  } else {
    highlighted = escapeHtml(rawCode);
  }
  const encoded = escapeAttr(rawCode);
  const lang = escapeAttr(info || "code");
  return (
    `<div class="v-code-wrap">` +
    `<div class="v-code-head"><span>${escapeHtml(info || "code")}</span>` +
    `<div class="v-code-head-actions">` +
    `<button type="button" class="v-code-copy-btn" data-open-workbench="${encoded}" data-code-lang="${lang}" title="发送到右侧工作台">${WORKBENCH_SVG}</button>` +
    `<button type="button" class="v-code-copy-btn" data-copy-code="${encoded}" title="复制代码">${COPY_SVG}</button>` +
    `</div></div>` +
    `<pre><code class="hljs">${highlighted}</code></pre></div>`
  );
};

export function sanitizeSvgHtml(raw: string): string {
  const cleaned = raw
    .replace(/<script[\s\S]*?<\/script>/giu, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
    .replace(/javascript:/giu, "");
  const match = /<svg[\s\S]*<\/svg>/iu.exec(cleaned);
  return match ? match[0] : "";
}

export function renderMarkdownHtml(source: string): string {
  return md.render(source || "");
}
