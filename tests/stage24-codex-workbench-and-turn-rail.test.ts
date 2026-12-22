import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { countUnifiedDiffStats, parseUnifiedDiffPatch } from "../src/shared/unified-diff";

function readSrc(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}

test("1. parseUnifiedDiffPatch 与 countUnifiedDiffStats 精准解析原生 git diff 且过滤文件头", () => {
  const gitPatch = [
    "diff --git a/src/demo.ts b/src/demo.ts",
    "index 1111111..2222222 100644",
    "--- a/src/demo.ts",
    "+++ b/src/demo.ts",
    "@@ -4,4 +4,4 @@ export function demo() {",
    " const stay = 1;",
    "--- old horizontal comment",
    "-const oldVal = 2;",
    "+const newVal = 3;",
    "+const extra = 4;",
    "\\ No newline at end of file",
  ].join("\n");

  const lines = parseUnifiedDiffPatch(gitPatch);
  assert.equal(
    lines.some((l) => l.text.includes("diff --git") || l.text.includes("index 1111111")),
    false,
    "不得将 diff --git 或 index 头混入差异行",
  );
  assert.equal(
    lines.some((l) => l.text === "a/src/demo.ts" || l.text === "b/src/demo.ts"),
    false,
    "不得将 --- a/ 或 +++ b/ 路径头误判为代码增删行",
  );
  assert.ok(
    lines.some((l) => l.type === "del" && l.oldLine === 5 && l.text === "-- old horizontal comment"),
    "hunk 内实际删除的 -- 行必须完整保留为 del 行",
  );
  assert.ok(
    lines.some((l) => l.type === "add" && l.newLine === 6 && l.text === "const extra = 4;"),
  );

  const stats = countUnifiedDiffStats(gitPatch);
  assert.equal(stats.added, 2);
  assert.equal(stats.removed, 2);

  // 未跟踪新文件无 @@ hunk 头的简化新增补丁也应正确渲染
  const untrackedPatch = ["--- /dev/null", "+++ b/notes.tex", "+ \\section{Intro}", "+ Hello"].join("\n");
  const untrackedLines = parseUnifiedDiffPatch(untrackedPatch);
  assert.equal(untrackedLines.length, 2);
  assert.equal(untrackedLines[0]?.type, "add");
  assert.equal(untrackedLines[0]?.newLine, 1);
  assert.deepEqual(countUnifiedDiffStats(untrackedPatch), { added: 2, removed: 0 });
});

test("2. 右侧辅助工作台（Codex 风格）与悬浮进度解耦及去重静态契约", () => {
  const app = readSrc("src/renderer/App.tsx");
  assert.match(app, /const \[progressOpen, setProgressOpen\] = useState\(false\);/);
  assert.match(app, /useState<WorkbenchTab>\("diff"\)/);
  assert.match(app, /if \(workbenchOpen\) setProgressOpen\(false\);/);
  assert.match(app, /setProgressOpen\(false\);\s*setWorkbenchOpen\(\(o\) => !o\);/);

  const topbar = readSrc("src/renderer/components/TopbarWorkspaceControl.tsx");
  assert.match(topbar, /progressOpen\?: boolean;/);
  assert.match(topbar, /const progressActive = Boolean\(progressOpen\);/);
  assert.match(topbar, /data-active=\{workbenchOpen \? "true" : "false"\}/);

  const wb = readSrc("src/renderer/components/WorkbenchPanel.tsx");
  assert.match(wb, /v-codex-wb-head/);
  assert.match(wb, /v-codex-wb-tabs/);
  assert.match(wb, /<span>改动<\/span>/);
  assert.match(wb, /<span>预览<\/span>/);
  assert.match(wb, /<span>画板<\/span>/);
  assert.match(wb, /<span>进程<\/span>/);
  assert.match(wb, /hasPendingPlan/);
  assert.match(wb, /hasPlanSection \? \(/);
  assert.match(wb, /<span>方案<\/span>/);
  assert.equal(/>\s*进度\s*<\/span>/.test(wb), false, "停靠辅助工作台内不得再出现重复的「进度」标签");

  const progressPane = readSrc("src/renderer/components/workbench/WorkbenchProgressPane.tsx");
  assert.match(progressPane, /\{floatingProgress \? \(\s*<div className="v-wb-claude-card">/);
  assert.match(progressPane, /onCloseFloating/);

  const diffPane = readSrc("src/renderer/components/workbench/WorkbenchDiffAndJobsPanes.tsx");
  assert.match(diffPane, /v-codex-scope-bar/);
  assert.match(diffPane, /未提交改动/);
  assert.match(diffPane, /回合快照/);
  assert.match(diffPane, /toolCallDiffs/);
  assert.match(diffPane, /UnifiedDiffView/);
  assert.match(diffPane, /countUnifiedDiffStats/);
  assert.match(diffPane, /v-codex-commit-bar/);

  const wbCss = readSrc("src/renderer/styles/07-codex-workbench.css");
  assert.match(wbCss, /\.v-workbench\.v-codex-wb/);
  assert.match(wbCss, /\.v-codex-wb-tabs[\s\S]*overflow:\s*visible/);
  assert.match(wbCss, /\.v-codex-art-strip[\s\S]*flex-wrap:\s*wrap/);
  assert.match(wbCss, /\.v-codex-scope-bar/);
  const vatraCss = readSrc("src/renderer/styles/vatra.css");
  assert.match(vatraCss, /07-codex-workbench\.css/);
});

test("3. 历史对话圆点导轨左置且悬浮摘要卡片对齐反重力风格", () => {
  const msgList = readSrc("src/renderer/components/MessageList.tsx");
  assert.match(msgList, /userTurns\.length >= 2/);
  const rail = readSrc("src/renderer/components/chat/TurnRail.tsx");
  assert.equal(rail.includes("第 ${idx + 1} 轮"), false, "悬浮提示应去除机械的「第 N 轮」前缀");

  const diffCss = readSrc("src/renderer/styles/02-composer-trace-diff.css");
  assert.match(diffCss, /\.v-messages-area:has\(\.v-turn-rail\)\s*\.v-messages-scroll\s*\{[^}]*padding-left:\s*38px;/s);
  assert.match(diffCss, /\.v-turn-rail\s*\{[^}]*left:\s*10px;[^}]*right:\s*auto;/s);
  assert.match(diffCss, /\.v-turn-card\s*\{[^}]*left:\s*30px;[^}]*border-radius:\s*10px;[^}]*box-shadow:\s*var\(--shadow-popover\);/s);
  assert.match(diffCss, /\.v-turn-rail-track\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto;/s, "轮次很多时导轨须可滚动，不得溢出窗口");
});
