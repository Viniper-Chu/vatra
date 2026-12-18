import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { svgArtifactDataUrl } from "../src/renderer/lib/markdown";

test("SVG 产物以图片 data URL 显示：补 xmlns，非 SVG 内容不显示", () => {
  const url = svgArtifactDataUrl('说明 <svg width="10"><a href="https://evil/x"><text>点我</text></a></svg> 尾');
  assert.ok(url.startsWith("data:image/svg+xml;charset=utf-8,"));
  const svg = decodeURIComponent(url.slice(url.indexOf(",") + 1));
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="10">/u);
  assert.ok(svg.endsWith("</svg>"));
  assert.equal(svgArtifactDataUrl("<p>no svg</p>"), "");
});

test("Electron 主窗口：拦截站外导航，RPC 桥只认 Vatra 渲染页", () => {
  const main = readFileSync(join(process.cwd(), "src", "main", "main.ts"), "utf8");
  for (const ev of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
    assert.ok(main.includes(`"${ev}", blockForeignNavigation`), `缺少 ${ev} 拦截`);
  }
  assert.match(main, /isAppRendererUrl\(event\.senderFrame\.url\)/u);
  const panel = readFileSync(join(process.cwd(), "src", "renderer", "components", "WorkbenchPanel.tsx"), "utf8");
  assert.ok(!/svg[\s\S]{0,120}dangerouslySetInnerHTML/u.test(panel.slice(panel.indexOf('activePreview.kind === "svg" ? ('))), "SVG 产物不得内联注入");
});
