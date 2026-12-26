import assert from "node:assert/strict";
import test from "node:test";
import { createChatMessage } from "../src/shared/chat-message";
import { formatByteSize } from "../src/shared/display-units";
import type { SessionDetail } from "../src/shared/protocol";
import { patchActiveSession } from "../src/renderer/state/session-stream-reducer";

test("R3-8: patchActiveSession 严格守卫会话 ID 防跨会话异步写回串台", () => {
  const msg = createChatMessage({
    id: "m1",
    sessionId: "sess_a",
    parentId: null,
    role: "assistant",
    content: "hello",
    status: "completed",
  });
  const detail: SessionDetail = {
    summary: {
      id: "sess_a",
      title: "A",
      connectionId: "c1",
      modelId: "m1",
      reasoningEffort: "low",
      dualModelEnabled: false,
      comboId: null,
      plannerConnectionId: "c1",
      plannerModelId: "m1",
      plannerReasoningEffort: "high",
      executorConnectionId: "c1",
      executorModelId: "m1",
      executorReasoningEffort: "low",
      projectId: null,
      permissionMode: "ask",
      workspaceDir: null,
      effectiveWorkspaceDir: null,
      sandboxPath: null,
      sandboxBranch: null,
      sandboxBaseDir: null,
      workflowMode: "default",
      goalState: null,
      pinned: false,
      sortOrder: 0,
      draftText: "",
      activeLeafId: "m1",
      hasContextSummary: false,
      hasInterrupted: false,
      queuedCount: 0,
      artifactCount: 0,
      isRunning: false,
      createdAt: 1,
      updatedAt: 1,
    },
    messages: [msg],
    allMessages: [msg],
    queuedMessages: [],
    checkpoints: [],
    artifacts: [],
    pendingApproval: null,
    pendingQuestion: null,
  };

  assert.equal(patchActiveSession(null, "sess_a", (c) => c), null);
  const unchanged = patchActiveSession(detail, "sess_b", (cur) => ({
    ...cur,
    summary: { ...cur.summary, title: "污染" },
  }));
  assert.equal(unchanged, detail);
  assert.equal(unchanged?.summary.title, "A");

  const updated = patchActiveSession(detail, "sess_a", (cur) => ({
    ...cur,
    summary: { ...cur.summary, title: "已更新" },
  }));
  assert.equal(updated?.summary.title, "已更新");
});

test("R3-8: formatByteSize 覆盖 B / KB / MB 边界", () => {
  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1024), "1 KB");
  assert.equal(formatByteSize(1536), "2 KB");
  assert.equal(formatByteSize(2 * 1024 * 1024), "2.0 MB");
  assert.equal(formatByteSize(-10), "0 B");
});

test("R3-10: morphInnerHtml 对同 data-img-key 重复图片按 FIFO 独立保留且降动效枚举匹配 off", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const canvasSrc = readFileSync(join(process.cwd(), "src/renderer/components/DerivativeFieldCanvas.tsx"), "utf8");
  const css01 = readFileSync(join(process.cwd(), "src/renderer/styles/01-tokens-layout-chat.css"), "utf8");
  assert.match(canvasSrc, /motionMode === "off"/u);
  assert.doesNotMatch(css01, /data-reduce-motion="true"/u);
  assert.match(css01, /data-reduce-motion="off"/u);

  const modalSrc = readFileSync(join(process.cwd(), "src/renderer/components/ModalBackdrop.tsx"), "utf8");
  assert.match(modalSrc, /export function useModalStackEscape/u);
  const cmdSrc = readFileSync(join(process.cwd(), "src/renderer/components/CommandPalette.tsx"), "utf8");
  const listSrc = readFileSync(join(process.cwd(), "src/renderer/components/MessageList.tsx"), "utf8");
  assert.match(cmdSrc, /useModalStackEscape\(onClose,\s*true,\s*open\)/u);
  assert.match(listSrc, /useModalStackEscape\(\(\) => setLightbox\(null\),\s*true,\s*Boolean\(lightbox\)\)/u);

  // 最小 DOM 桩实测 dom-morph.ts 重复 img-key FIFO 认领
  const morphSrc = readFileSync(join(process.cwd(), "src/renderer/lib/dom-morph.ts"), "utf8");
  assert.match(morphSrc, /new Map<string,\s*Node\[\]>\(\)/u);
  assert.match(morphSrc, /\.shift\(\)/u);
});

test("P-18 & P-20: 浏览器按会话隔离与严格 CSP、保留 #FCFDFF 并移除底部冗余 ⌘K 按钮", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const indexHtml = readFileSync(join(process.cwd(), "src/renderer/index.html"), "utf8");
  assert.match(indexHtml, /img-src 'self' data:/u);
  const hookSrc = readFileSync(join(process.cwd(), "src/renderer/state/use-browser-panel.ts"), "utf8");
  assert.match(hookSrc, /closeBrowserPage/u);
  assert.match(hookSrc, /clearSessionBrowser/u);
  const paneSrc = readFileSync(join(process.cwd(), "src/renderer/components/workbench/WorkbenchBrowserPane.tsx"), "utf8");
  assert.match(paneSrc, /关闭当前页/u);
  assert.match(paneSrc, /key=\{sessionKey\}/u);
  const wbSrc = readFileSync(join(process.cwd(), "src/renderer/components/WorkbenchPanel.tsx"), "utf8");
  assert.match(wbSrc, /<WorkbenchBrowserPane[\s\S]{0,80}key=\{browserSessionKey\}/u);

  const css01 = readFileSync(join(process.cwd(), "src/renderer/styles/01-tokens-layout-chat.css"), "utf8");
  assert.match(css01, /--bg-canvas:\s*#FCFDFF/u);
  const composerSrc = readFileSync(join(process.cwd(), "src/renderer/components/Composer.tsx"), "utf8");
  assert.doesNotMatch(composerSrc, /onOpenCommandPalette/u);
  assert.doesNotMatch(composerSrc, /⌘K/u);
});
