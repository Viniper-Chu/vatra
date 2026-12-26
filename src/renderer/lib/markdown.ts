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
const CHECK_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>';
const WORKBENCH_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.6"/><path d="M14 4.7v14.6M7.5 12h4M9.8 9.7 12.1 12l-2.3 2.3"/></svg>';
const ZOOM_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6"/></svg>';
const FOLDER_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.56.75L12 7.3h7a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>';

const PLAY_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5.6v12.8a.8.8 0 0 0 1.22.68l10.3-6.4a.8.8 0 0 0 0-1.36l-10.3-6.4A.8.8 0 0 0 8 5.6Z"/></svg>';

interface RenderMarkdownOptions {
  workspaceDir?: string | null;
  /** 正文仍在输出：末尾尚未写完的图片 / 链接语法先不显示，避免闪现源码。 */
  streaming?: boolean;
}

const INLINE_IMAGE_MAX_HEIGHT = 420;
const knownImageSizes = new Map<string, { width: number; height: number }>();

/** 记住已加载图片的原始尺寸，再次渲染同一图片时先占位，版面不跳动。 */
export function rememberImageSize(key: string, width: number, height: number): void {
  if (width > 0 && height > 0) knownImageSizes.set(key, { width, height });
}

function reservedSizeStyle(key: string): string {
  const size = knownImageSizes.get(key);
  if (!size) return "";
  const shown = Math.round(Math.min(size.width, (INLINE_IMAGE_MAX_HEIGHT * size.width) / size.height));
  return ` style="width:${shown}px;aspect-ratio:${size.width}/${size.height}"`;
}

export function trimUnfinishedTail(source: string): string {
  if ((source.match(/^\s*(?:```|~~~)/gmu)?.length ?? 0) % 2 === 1) return source;
  return source
    .replace(/!(?:\[[^\]\n]*(?:\](?:\([^)\n]*)?)?)?$/u, "")
    .replace(/\[([^\]\n]+)\]\([^)\n]*$/u, "$1");
}

export function toFileUrl(absPath: string): string {
  const norm = absPath.replace(/\\/gu, "/");
  const prefixed = norm.startsWith("/") ? norm : `/${norm}`;
  return `file://${encodeURI(prefixed)}`;
}

export function normalizeMarkdownLocalLinks(source: string): string {
  // 将含空格或特殊字符的本机路径 Markdown 链接自动包入 <...>，避免因空格中断链接识别
  const segments = source.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]*?\$\$)/gu);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg.replace(
        /\[([^\]]+)\]\(((?:\/(?:Users|Applications|tmp|var|opt|Library|System|Volumes)\/|~\/|file:\/\/|\.\.?\/)[^)\r\n]+)\)/gu,
        (_m, label: string, target: string) => {
          const trimmed = target.trim();
          if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
            return `[${label}](${trimmed})`;
          }
          if (/[\s\u3000()（）]/u.test(trimmed)) {
            return `[${label}](<${trimmed}>)`;
          }
          return `[${label}](${trimmed})`;
        },
      );
    })
    .join("");
}

function stripLocalLineAnchor(rawPath: string): { cleanPath: string; lineRange?: string } {
  const hashMatch = /^(.+?)#L?(\d+(?:-L?\d+)?)$/u.exec(rawPath);
  if (hashMatch) {
    return { cleanPath: hashMatch[1], lineRange: `L${hashMatch[2].replace(/-L/gu, "-")}` };
  }
  const colonMatch = /^(.+?):(\d+)(?::\d+)?$/u.exec(rawPath);
  if (colonMatch && !/^[A-Za-z]:$/u.test(colonMatch[1])) {
    return { cleanPath: colonMatch[1], lineRange: `L${colonMatch[2]}` };
  }
  return { cleanPath: rawPath };
}

export function resolveLocalHrefTarget(
  rawHref: string,
  workspaceDir?: string | null,
): { localPath: string; lineRange?: string; fileUrl: string } | null {
  let trimmed = rawHref.trim().replace(/^<|>$/gu, "");
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("data:")) return null;
  if (/^(https?|mailto|tel|blob):/iu.test(trimmed)) return null;
  if (/%[0-9A-Fa-f]{2}/u.test(trimmed)) {
    try {
      trimmed = decodeURI(trimmed);
    } catch {
      // 保留含字面百分号但非合法百分号编码的路径
    }
  }
  if (trimmed.startsWith("file://")) {
    const noProto = trimmed.replace(/^file:\/\//u, "");
    const { cleanPath, lineRange } = stripLocalLineAnchor(noProto);
    return { localPath: cleanPath, lineRange, fileUrl: toFileUrl(cleanPath) };
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) return null;
  const { cleanPath: unwrappedPath, lineRange } = stripLocalLineAnchor(trimmed);
  if (unwrappedPath.startsWith("/") || unwrappedPath.startsWith("~/")) {
    return { localPath: unwrappedPath, lineRange, fileUrl: toFileUrl(unwrappedPath) };
  }
  const cleanRel = unwrappedPath.replace(/^\.\//u, "");
  if (workspaceDir) {
    const base = workspaceDir.replace(/[/\\]+$/u, "");
    return {
      localPath: cleanRel,
      lineRange,
      fileUrl: toFileUrl(`${base}/${cleanRel}`),
    };
  }
  return {
    localPath: cleanRel,
    lineRange,
    fileUrl: cleanRel,
  };
}

function isLikelyInlineFileToken(tokenText: string): boolean {
  const trimmed = tokenText.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (/[\r\n|`$;<>]/u.test(trimmed)) return false;
  if (/^(?:https?|mailto|file):\/\//iu.test(trimmed)) return trimmed.startsWith("file://");
  if (/^(?:\/(?:Users|Applications|tmp|var|opt|Library)\/|~\/)/u.test(trimmed)) return true;
  if (/\s/u.test(trimmed)) return false;
  return /^(?:\.\.?\/)?[A-Za-z0-9_.\-/]+\.(?:ts|tsx|js|jsx|mjs|cjs|css|scss|py|md|tex|json|yaml|yml|pdf|docx|xlsx|pptx|png|jpg|jpeg|webp|svg)(?:(?:#L?\d+(?:-L?\d+)?)|(?::\d+(?::\d+)?))?$/iu.test(
    trimmed,
  );
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

md.inline.ruler.before("escape", "math_inline", inlineMathRule);
md.block.ruler.before("fence", "math_block", blockMathRule, { alt: ["paragraph", "reference", "blockquote", "list"] });

// 含图片的段落拆分为独立图片组容器与文本段落（HTML5 中 <p> 内不能放 <figure>），多图时并排
md.core.ruler.push("figure_group", (state) => {
  const TokenCtor = state.Token;
  const nextTokens: typeof state.tokens = [];
  for (let idx = 0; idx < state.tokens.length; idx++) {
    const open = state.tokens[idx]!;
    const inline = state.tokens[idx + 1];
    const close = state.tokens[idx + 2];
    if (open.type !== "paragraph_open" || open.hidden || !inline?.children || !close || close.type !== "paragraph_close") {
      nextTokens.push(open);
      continue;
    }
    const children = inline.children;
    const hasImage = children.some((t) => t.type === "image");
    if (!hasImage) {
      nextTokens.push(open, inline, close);
      idx += 2;
      continue;
    }
    const onlyImages = children.every(
      (t) => t.type === "image" || t.type === "softbreak" || t.type === "hardbreak" || (t.type === "text" && !t.content.trim()),
    );
    if (onlyImages) {
      const images = children.filter((t) => t.type === "image");
      inline.children = images;
      open.tag = "div";
      close.tag = "div";
      open.attrSet("class", "v-ans-figs");
      if (images.length > 1) open.attrSet("data-multi", "true");
      nextTokens.push(open, inline, close);
      idx += 2;
      continue;
    }

    // 检查图片是否位于顶层（nesting === 0）；若嵌在链接等行内容器内则仅将外层 <p> 降为 <div>
    let depth = 0;
    let nestedImage = false;
    for (const child of children) {
      if (child.type === "image" && depth > 0) {
        nestedImage = true;
        break;
      }
      depth += child.nesting;
    }
    if (nestedImage) {
      open.tag = "div";
      close.tag = "div";
      nextTokens.push(open, inline, close);
      idx += 2;
      continue;
    }

    // 图文混排：按顶层 image 拆成交替的 <p> 与 <div class="v-ans-figs">
    const isBreakOrBlank = (t: (typeof children)[number]) =>
      t.type === "softbreak" || t.type === "hardbreak" || (t.type === "text" && !t.content.trim());
    let textBuf: typeof children = [];
    let imgBuf: typeof children = [];

    const flushText = () => {
      while (textBuf.length > 0 && isBreakOrBlank(textBuf[0]!)) textBuf.shift();
      while (textBuf.length > 0 && isBreakOrBlank(textBuf[textBuf.length - 1]!)) textBuf.pop();
      if (textBuf.length === 0) return;
      const pOpen = new TokenCtor("paragraph_open", "p", 1);
      pOpen.block = true;
      const pInline = new TokenCtor("inline", "", 0);
      pInline.children = textBuf;
      const pClose = new TokenCtor("paragraph_close", "p", -1);
      pClose.block = true;
      nextTokens.push(pOpen, pInline, pClose);
      textBuf = [];
    };

    const flushImages = () => {
      if (imgBuf.length === 0) return;
      const dOpen = new TokenCtor("paragraph_open", "div", 1);
      dOpen.block = true;
      dOpen.attrSet("class", "v-ans-figs");
      if (imgBuf.length > 1) dOpen.attrSet("data-multi", "true");
      const dInline = new TokenCtor("inline", "", 0);
      dInline.children = imgBuf;
      const dClose = new TokenCtor("paragraph_close", "div", -1);
      dClose.block = true;
      nextTokens.push(dOpen, dInline, dClose);
      imgBuf = [];
    };

    depth = 0;
    for (const child of children) {
      if (child.type === "image" && depth === 0) {
        flushText();
        imgBuf.push(child);
      } else if (imgBuf.length > 0 && depth === 0 && isBreakOrBlank(child)) {
        // 连续图片之间的换行合并进同一图片组
        continue;
      } else {
        flushImages();
        textBuf.push(child);
      }
      depth += child.nesting;
    }
    flushImages();
    flushText();
    idx += 2;
  }
  state.tokens = nextTokens;
});

md.renderer.rules.math_inline = (tokens: TokenList, idx: number) => renderLatex(tokens[idx].content, false);
md.renderer.rules.math_block = (tokens: TokenList, idx: number) =>
  `<div class="katex-display">${renderLatex(tokens[idx].content, true)}</div>`;

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = String(tokens[idx].attrGet("href") ?? "");
  const local = resolveLocalHrefTarget(href, (env as RenderMarkdownOptions | undefined)?.workspaceDir);
  if (local) {
    const displayTarget = local.lineRange ? `${local.localPath}#${local.lineRange}` : local.localPath;
    tokens[idx].attrSet("href", "#");
    tokens[idx].attrSet("class", "v-ans-file-link v-codex-file-pill");
    tokens[idx].attrSet("data-local-file", displayTarget);
    if (local.lineRange) {
      tokens[idx].attrSet("data-line-range", local.lineRange);
    }
    tokens[idx].attrSet(
      "title",
      `点击在工作台预览 / ⌘点击系统打开 / ⌥点击在访达显示：${displayTarget}`,
    );
  } else {
    tokens[idx].attrSet("target", "_blank");
    tokens[idx].attrSet("rel", "noopener noreferrer");
  }
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.code_inline = (tokens, idx, _options, env) => {
  const raw = tokens[idx].content;
  if (isLikelyInlineFileToken(raw)) {
    const local = resolveLocalHrefTarget(raw, (env as RenderMarkdownOptions | undefined)?.workspaceDir);
    if (local) {
      const displayTarget = local.lineRange ? `${local.localPath}#${local.lineRange}` : local.localPath;
      return `<a href="#" class="v-ans-file-link v-codex-code-link" data-local-file="${escapeAttr(displayTarget)}" title="点击在工作台预览 / ⌘点击系统打开 / ⌥点击在访达显示：${escapeAttr(displayTarget)}"><code>${escapeHtml(raw)}</code></a>`;
    }
  }
  return `<code>${escapeHtml(raw)}</code>`;
};

md.renderer.rules.image = (tokens, idx, _options, env) => {
  const token = tokens[idx];
  const rawSrc = String(token.attrGet("src") ?? "");
  const altText = String(token.content || token.attrGet("alt") || token.attrGet("title") || "");
  const local = resolveLocalHrefTarget(rawSrc, (env as RenderMarkdownOptions | undefined)?.workspaceDir);
  const resolvedSrc = local ? local.fileUrl : rawSrc;
  const caption = altText.trim();
  const dataLocalAttr = local ? ` data-local-file="${escapeAttr(local.localPath)}"` : "";
  const revealBtn = local
    ? `<button type="button" class="v-ans-img-btn" data-reveal-file="${escapeAttr(local.localPath)}" title="在访达中显示" aria-label="在访达中显示">${FOLDER_SVG}</button>`
    : "";
  return (
    `<figure class="v-ans-figure">` +
    `<div class="v-ans-img-wrap">` +
    `<img src="${escapeAttr(resolvedSrc)}" alt="${escapeAttr(caption)}" decoding="sync" class="v-ans-img" data-img-key="${escapeAttr(resolvedSrc)}"${reservedSizeStyle(resolvedSrc)} data-zoom-src="${escapeAttr(resolvedSrc)}" data-zoom-alt="${escapeAttr(caption)}"${dataLocalAttr} />` +
    `<div class="v-ans-img-actions">` +
    `<button type="button" class="v-ans-img-btn" data-zoom-src="${escapeAttr(resolvedSrc)}" data-zoom-alt="${escapeAttr(caption)}"${dataLocalAttr} title="放大查看" aria-label="放大查看">${ZOOM_SVG}</button>` +
    revealBtn +
    `</div>` +
    `</div>` +
    (caption ? `<figcaption class="v-ans-caption">${escapeHtml(caption)}</figcaption>` : "") +
    `</figure>`
  );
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
  const lang = escapeAttr(info || "code");
  return (
    `<div class="v-code-wrap">` +
    `<div class="v-code-head"><span>${escapeHtml(info || "code")}</span>` +
    `<div class="v-code-head-actions">` +
    (/^html?$/iu.test(info)
      ? `<button type="button" class="v-code-copy-btn" data-code-action="run" title="在内置浏览器中运行并交互">${PLAY_SVG}</button>`
      : "") +
    `<button type="button" class="v-code-copy-btn" data-code-action="workbench" data-code-lang="${lang}" title="发送到右侧工作台">${WORKBENCH_SVG}</button>` +
    `<button type="button" class="v-code-copy-btn" data-code-action="copy" title="复制代码"><span class="v-code-copy-ic">${COPY_SVG}</span><span class="v-code-check-ic">${CHECK_SVG}</span></button>` +
    `</div></div>` +
    `<pre><code class="hljs">${highlighted}</code></pre></div>`
  );
};

/**
 * SVG 产物以图片（data URL）显示，而非内联 HTML：图片上下文中的 SVG 不执行脚本、链接不可点击、不加载外部资源，
 * 因此无需（也不应依赖）正则清洗。无 <svg> 根元素时返回空串。
 */
export function svgArtifactDataUrl(raw: string): string {
  const match = /<svg[\s\S]*<\/svg>/iu.exec(raw);
  if (!match) return "";
  let svg = match[0];
  if (!/^<svg[^>]*\sxmlns\s*=/iu.test(svg)) svg = svg.replace(/^<svg/iu, '<svg xmlns="http://www.w3.org/2000/svg"');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function renderMarkdownHtml(source: string, options?: RenderMarkdownOptions): string {
  const normalized = normalizeMarkdownLocalLinks(options?.streaming ? trimUnfinishedTail(source || "") : source || "");
  return md.render(normalized, options ? { workspaceDir: options.workspaceDir } : undefined);
}

/** 正文内嵌的本机图片路径（与图片渲染同一解析规则）。 */
export function listMarkdownImagePaths(source: string, workspaceDir?: string | null): string[] {
  if (!source.includes("![")) return [];
  return md
    .parse(normalizeMarkdownLocalLinks(source), {})
    .flatMap((t) => t.children ?? [])
    .filter((t) => t.type === "image")
    .map((t) => resolveLocalHrefTarget(String(t.attrGet("src") ?? ""), workspaceDir)?.localPath)
    .filter((p): p is string => Boolean(p));
}
