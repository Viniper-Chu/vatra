import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildMemoryContextPrompt, discoverContextRuleFiles } from "../src/backend/memory-store";
import { listMarkdownImagePaths, rememberImageSize, renderMarkdownHtml, trimUnfinishedTail } from "../src/renderer/lib/markdown";
import { isArtifactHeld, streamingAssistantId } from "../src/shared/artifact-visibility";
import { resolveFileUrl, toFileUrl } from "../src/shared/file-url";
import { browserAddressLabel, htmlSnippetUrl, isAllowedBrowserUrl, resolveBrowserInput } from "../src/shared/browser-url";

const readSrc = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

test("内置浏览器只放行网页、本机 HTML 与 HTML 片段", () => {
  for (const ok of ["https://example.com/a", "http://localhost:3000", "file:///w/%E8%AE%B2%E4%B9%89/a.html", htmlSnippetUrl("<b>好</b>")]) {
    assert.ok(isAllowedBrowserUrl(ok), ok);
  }
  for (const bad of ["file:///etc/passwd", "file:///w/a.html.txt", "file://host/a.html", "javascript:alert(1)", "data:image/png;base64,AA", "data:text/html,<b>", "chrome://settings", "", "abc"]) {
    assert.equal(isAllowedBrowserUrl(bad), false, bad);
  }
});

test("地址栏输入：网址补协议，其余作为搜索词，危险协议拒绝", () => {
  assert.equal(resolveBrowserInput(" example.com/x "), "https://example.com/x");
  assert.equal(resolveBrowserInput("localhost:5173"), "http://localhost:5173");
  assert.equal(resolveBrowserInput("https://a.cn"), "https://a.cn");
  assert.match(resolveBrowserInput("蛛网图 收敛")!, /^https:\/\/www\.bing\.com\/search\?q=%/u);
  assert.equal(resolveBrowserInput("javascript:alert(1)"), null);
  assert.equal(resolveBrowserInput("file:///etc/hosts"), null);
  assert.equal(resolveBrowserInput("  "), null);
  assert.equal(browserAddressLabel("file:///w/%E8%AE%B2.html"), "/w/讲.html");
  assert.equal(browserAddressLabel(htmlSnippetUrl("x")), "HTML 片段预览");
});

test("内置浏览器访客页无桥、无 Node、独立分区，且只由 browser-guest 配置", () => {
  const guest = readSrc("src/main/browser-guest.ts");
  for (const rule of ["delete prefs.preload", "nodeIntegration = false", "contextIsolation = true", "sandbox = true", "params.partition !== BROWSER_PARTITION", 'action: "deny"']) {
    assert.ok(guest.includes(rule), `缺少 ${rule}`);
  }
  assert.match(readSrc("src/main/main.ts"), /installBrowserGuestGuards\(mainWindow\)/u);
});

test("流式正文：未写完的图片 / 链接不露源码，代码块内不处理", () => {
  assert.equal(trimUnfinishedTail("见图 ![说明](fig"), "见图 ");
  assert.equal(trimUnfinishedTail("见图 ![说"), "见图 ");
  assert.equal(trimUnfinishedTail("参见 [百科](https://a.b"), "参见 百科");
  assert.equal(trimUnfinishedTail("![说明](fig.png) 后文"), "![说明](fig.png) 后文");
  assert.equal(trimUnfinishedTail("```js\na[1](b"), "```js\na[1](b");
});

test("对话图片：独立图片段落成组渲染，已知尺寸先占位", () => {
  const html = renderMarkdownHtml("![甲](a.png)\n![乙](b.png)", { workspaceDir: "/w" });
  assert.match(html, /^<div class="v-ans-figs" data-multi="true"><figure/u);
  assert.equal(html.includes("<p>"), false);
  assert.match(html, /data-img-key="file:\/\/\/w\/a\.png"/u);
  assert.equal(html.includes("aspect-ratio"), false);
  rememberImageSize("file:///w/a.png", 1000, 840);
  assert.match(renderMarkdownHtml("![甲](a.png)", { workspaceDir: "/w" }), /width:500px;aspect-ratio:1000\/840/u);
  assert.deepEqual(listMarkdownImagePaths("![甲](a.png) 与 ![](https://x.y/z.png)", "/w"), ["a.png"]);
});

test("对话正文只经 MarkdownView 渲染，流式期间不得整段重写 HTML", () => {
  for (const rel of ["AssistantMessageItem.tsx", "InterleavedTurnStream.tsx"]) {
    const src = readSrc(`src/renderer/components/chat/${rel}`);
    assert.match(src, /<MarkdownView/u);
    assert.equal(src.includes("dangerouslySetInnerHTML"), false, `${rel} 须使用 MarkdownView`);
  }
});

test("回答未输出完时本轮产物不展示，方案除外", () => {
  const messages = [
    { id: "a1", role: "assistant" as const, status: "completed" as const },
    { id: "a2", role: "assistant" as const, status: "streaming" as const },
  ];
  const id = streamingAssistantId(messages);
  assert.equal(id, "a2");
  assert.equal(isArtifactHeld({ kind: "svg", messageId: "a2" }, id), true);
  assert.equal(isArtifactHeld({ kind: "plan", messageId: "a2" }, id), false);
  assert.equal(isArtifactHeld({ kind: "svg", messageId: "a1" }, id), false);
  assert.equal(isArtifactHeld({ kind: "svg", messageId: "a2" }, streamingAssistantId(messages.slice(0, 1))), false);
});

test("内置 AGENT.md 注入每个对话且排在最前，完整不截断", () => {
  assert.ok(existsSync(join(process.cwd(), "skills", "AGENT.md")));
  const first = discoverContextRuleFiles(null)[0]!;
  assert.equal(first.scope, "builtin");
  assert.equal(first.preview.length, first.charCount, "内置准则不得超过注入上限");
  const { prompt } = buildMemoryContextPrompt({ dataDir: join(process.cwd(), "不存在"), workspaceRoot: null });
  assert.ok(prompt.includes("Vatra 工作准则"));
});

test("本机文件地址：文件名含 #、? 时仍指向原文件，Markdown 图片与产物缩略图同一规则", () => {
  const path = "/w/第1章#导数?/图 1.png";
  assert.equal(decodeURIComponent(new URL(toFileUrl(path)).pathname), path);
  assert.ok(isAllowedBrowserUrl(toFileUrl("/w/演示#2.html")));
  assert.equal(resolveFileUrl("./a#1.png", "/w/"), "file:///w/a%231.png");
  assert.equal(resolveFileUrl("a.png", null), "a.png");
  assert.equal(resolveFileUrl("https://x.y/a.png", "/w"), "https://x.y/a.png");
  assert.match(renderMarkdownHtml("![图](a%231.png)", { workspaceDir: "/w" }), /src="file:\/\/\/w\/a%231\.png"/u);
});
