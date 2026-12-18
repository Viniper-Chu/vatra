import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parseCompactCommand } from "../src/shared/path-utils";
import {
  DEFAULT_APP_SETTINGS,
  VATRA_APP_VERSION,
  normalizeUserAvatarDataUrl,
} from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage22");
const dbPath = join(tmpRoot, "stage22.sqlite");
const secrets = createMemorySecretStore();

let db: VatraDatabase;
let runs: RunManager;
let ctx: { db: VatraDatabase; secrets: ReturnType<typeof createMemorySecretStore>; runs: RunManager };

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
  db = new VatraDatabase({ dbPath });
  runs = new RunManager(db, secrets, { approvalTimeoutMs: 120 });
  ctx = { db, secrets, runs };
});

after(() => {
  runs.dispose();
  db.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. VATRA_APP_VERSION 与 parseCompactCommand 指令解析", () => {
  assert.match(VATRA_APP_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.equal(DEFAULT_APP_SETTINGS.userAvatarDataUrl, null);

  assert.deepEqual(parseCompactCommand("/compact"), { isCompact: true });
  assert.deepEqual(parseCompactCommand("  /compact   "), { isCompact: true });
  assert.deepEqual(parseCompactCommand("/COMPACT  保留公式推导与文件路径 "), {
    isCompact: true,
    focusHint: "保留公式推导与文件路径",
  });
  assert.deepEqual(parseCompactCommand("/compact_other"), { isCompact: false });
  assert.deepEqual(parseCompactCommand("请帮我压缩一下"), { isCompact: false });
});

test("2. chat.compact 支持单轮普通对话（<=2 条消息）离线兜底压缩与 focusHint", async () => {
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: "conn-deepseek",
    modelId: "deepseek-chat",
    reasoningEffort: "low",
    permissionMode: "ask",
  });
  const sid = sess.summary.id;

  await assert.rejects(
    () => dispatchRpc(ctx, "chat.compact", { sessionId: sid }),
    /尚无历史消息/,
  );

  db.insertMessage({
    id: "m_u1",
    sessionId: sid,
    parentId: null,
    role: "user",
    content: "整理高三数学导数恒成立典型例题",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: 1000,
    updatedAt: 1001,
  });
  db.insertMessage({
    id: "m_a1",
    sessionId: sid,
    parentId: "m_u1",
    role: "assistant",
    content: "已完成 3 道含参单调性与极值点偏移例题梳理。",
    thinkingSegments: [],
    toolCalls: [],
    status: "completed",
    createdAt: 1002,
    updatedAt: 1003,
  });

  const compacted = await dispatchRpc(ctx, "chat.compact", {
    sessionId: sid,
    focusHint: "保留极值点偏移结论",
  });
  assert.equal(compacted.compactedCount, 2);
  assert.equal(compacted.session.compactedUntilMessageId, "m_a1");
  assert.ok(compacted.summaryText.length > 0);
  assert.ok(compacted.summaryText.includes("保留极值点偏移结论"));
});

test("3. userAvatarDataUrl 安全归一化与 SQLite 持久化", async () => {
  const sampleSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>').toString("base64");
  const validDataUrl = `data:image/svg+xml;base64,${sampleSvg}`;

  assert.equal(normalizeUserAvatarDataUrl(validDataUrl), validDataUrl);
  assert.equal(normalizeUserAvatarDataUrl("javascript:alert(1)"), null);
  assert.equal(normalizeUserAvatarDataUrl("https://example.com/a.png"), null);
  assert.equal(normalizeUserAvatarDataUrl("data:text/html;base64,PHNjcmlwdD4="), null);
  assert.equal(normalizeUserAvatarDataUrl(`data:image/png;base64,${"A".repeat(700_000)}`), null);

  const updated = await dispatchRpc(ctx, "settings.update", {
    userAvatarDataUrl: validDataUrl,
  });
  assert.equal(updated.userAvatarDataUrl, validDataUrl);

  const reopened = new VatraDatabase({ dbPath });
  try {
    assert.equal(reopened.getSettings().userAvatarDataUrl, validDataUrl);
  } finally {
    reopened.close();
  }

  const cleared = await dispatchRpc(ctx, "settings.update", {
    userAvatarDataUrl: "invalid-url",
  });
  assert.equal(cleared.userAvatarDataUrl, null);
});

test("4. v0.0.9 UI 交互、动效、头像与融合进度工作台静态契约", () => {
  const readSrc = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

  const composer = readSrc("src/renderer/components/Composer.tsx");
  assert.match(composer, /parseCompactCommand/);
  assert.match(composer, /"\/compact "/);
  assert.match(composer, /v-compact-status-strip/);

  const chatActions = readSrc("src/renderer/state/use-vatra-chat-actions.ts");
  assert.match(chatActions, /parseCompactCommand/);
  assert.match(chatActions, /onCompactSession/);

  const hoverScroll = readSrc("src/renderer/components/HoverScrollLabel.tsx");
  assert.match(hoverScroll, /ResizeObserver/);
  assert.match(hoverScroll, /v-hover-scroll/);

  const reviewCss = readSrc("src/renderer/styles/06-turn-review-telemetry.css");
  assert.match(reviewCss, /\.v-hover-scroll-track/);
  assert.match(reviewCss, /text-overflow:\s*clip/);

  const icons = readSrc("src/renderer/components/Icons.tsx");
  assert.match(icons, /v-infinity-comet/);
  assert.match(icons, /linearGradient/);

  const userAvatar = readSrc("src/renderer/components/UserAvatar.tsx");
  assert.match(userAvatar, /AVATAR_PRESETS/);
  assert.match(userAvatar, /resizeImageFileToAvatarDataUrl/);

  const settings = readSrc("src/renderer/components/SettingsModal.tsx");
  assert.match(settings, /个人形象/);

  const topbar = readSrc("src/renderer/components/TopbarWorkspaceControl.tsx");
  assert.match(topbar, /onOpenProgress/);
  assert.match(topbar, /进度/);

  const progressPane = readSrc("src/renderer/components/workbench/WorkbenchProgressPane.tsx");
  assert.match(progressPane, /v-wb-claude-divider/);
  assert.match(progressPane, /本次会话中已使用/);
  assert.match(progressPane, /HoverScrollLabel/);
});
