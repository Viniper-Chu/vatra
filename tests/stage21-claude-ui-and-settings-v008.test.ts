import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  DEFAULT_APP_SETTINGS,
  VATRA_APP_VERSION,
} from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { RunManager } from "../src/backend/run-manager";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage21");
const dbPath = join(tmpRoot, "stage21.sqlite");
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

test("1. VATRA_APP_VERSION 与默认外观偏好设置", () => {
  assert.match(VATRA_APP_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.equal(DEFAULT_APP_SETTINGS.replyFontFamily, "sans");
  assert.equal(DEFAULT_APP_SETTINGS.chatWidthMode, "narrow");
  assert.equal(DEFAULT_APP_SETTINGS.reduceMotion, "system");
});

test("2. SQLite + dispatchRpc settings.update 持久化 replyFontFamily / chatWidthMode / reduceMotion", async () => {
  const initial = await dispatchRpc(ctx, "bootstrap.load", {});
  assert.equal(initial.settings.replyFontFamily, "sans");
  assert.equal(initial.settings.chatWidthMode, "narrow");
  assert.equal(initial.settings.reduceMotion, "system");

  const updated = await dispatchRpc(ctx, "settings.update", {
    replyFontFamily: "serif",
    chatWidthMode: "wide",
    reduceMotion: "off",
  });
  assert.equal(updated.replyFontFamily, "serif");
  assert.equal(updated.chatWidthMode, "wide");
  assert.equal(updated.reduceMotion, "off");

  // 重新打开 SQLite 实例确认磁盘持久落库
  const reopened = new VatraDatabase({ dbPath });
  try {
    const persisted = reopened.getSettings();
    assert.equal(persisted.replyFontFamily, "serif");
    assert.equal(persisted.chatWidthMode, "wide");
    assert.equal(persisted.reduceMotion, "off");
  } finally {
    reopened.close();
  }

  // 非法取值回落保护
  const normalized = await dispatchRpc(ctx, "settings.update", {
    replyFontFamily: "invalid" as unknown as "sans",
    chatWidthMode: "invalid" as unknown as "narrow",
    reduceMotion: "invalid" as unknown as "system",
  });
  assert.equal(normalized.replyFontFamily, "sans");
  assert.equal(normalized.chatWidthMode, "narrow");
  assert.equal(normalized.reduceMotion, "system");
});

test("3. Claude Desktop 界面与交互静态契约检查", () => {
  const readSrc = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

  const icons = readSrc("src/renderer/components/Icons.tsx");
  assert.match(icons, /export const ClaudeSparkleClusterIcon/);
  assert.match(icons, /export const MonitorSystemIcon/);
  assert.match(icons, /export const SunLightIcon/);
  assert.match(icons, /export const MoonDarkIcon/);

  const stream = readSrc("src/renderer/components/chat/InterleavedTurnStream.tsx");
  assert.match(stream, /AsymmetricInfinityMark/);
  assert.match(stream, /thoughtSummaryPreview/);

  const userBlocks = readSrc("src/renderer/components/chat/UserAndBlindBlocks.tsx");
  assert.match(userBlocks, /v-msg-user-meta/);

  const menus = readSrc("src/renderer/components/composer/ComposerModelAndPermMenus.tsx");
  assert.match(menus, /思考强度/);
  assert.match(menus, /更多模型/);
  assert.match(menus, /权限模式/);
  assert.match(menus, /v-cascade-submenu/);

  const sidebar = readSrc("src/renderer/components/Sidebar.tsx");
  assert.match(sidebar, /onOpenSearch/);
  assert.match(sidebar, /<span>搜索<\/span>/);
  assert.match(sidebar, /⌘K/);

  const topbar = readSrc("src/renderer/components/TopbarWorkspaceControl.tsx");
  assert.match(topbar, /aria-label="进度"/);

  const workbench = readSrc("src/renderer/components/WorkbenchPanel.tsx");
  assert.match(workbench, /<span>改动<\/span>/);
  assert.match(workbench, /<span>预览<\/span>/);
  assert.match(workbench, /<span>画板<\/span>/);
  assert.match(workbench, /<span>进程<\/span>/);

  const planPane = readSrc("src/renderer/components/workbench/WorkbenchProgressPane.tsx");
  assert.match(planPane, /<span>进度<\/span>/);
  assert.match(planPane, /<span>本次会话中已使用<\/span>/);
  assert.match(planPane, /v-wb-claude-card/);
  assert.match(planPane, /v-wb-progress-list/);

  const settings = readSrc("src/renderer/components/SettingsModal.tsx");
  assert.match(settings, /搜索设置/);
  assert.match(settings, /v-settings-nav-sep/);
  assert.match(settings, /v-theme-icon-pill/);
  assert.match(settings, /回复字体/);
  assert.match(settings, /对话记录宽度/);
  assert.match(settings, /字号与缩放/);
  assert.match(settings, /动效/);
});

test("4. 渲染层零 U+00B7 中点符与全源码单文件行数上限门禁", () => {
  const walk = (dir: string, exts: string[], out: string[] = []): string[] => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, exts, out);
      else if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
    }
    return out;
  };

  for (const file of walk(join(process.cwd(), "src", "renderer"), [".ts", ".tsx"])) {
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes("\u00b7"), false, `${file} 不得包含 U+00B7 中点符`);
  }

  for (const file of walk(join(process.cwd(), "src"), [".ts", ".tsx"])) {
    const lines = readFileSync(file, "utf8").split("\n").length;
    assert.ok(lines <= 1250, `${file} 超过 1250 行上限（当前 ${lines} 行）`);
  }

  for (const file of walk(join(process.cwd(), "src"), [".css"])) {
    const lines = readFileSync(file, "utf8").split("\n").length;
    assert.ok(lines <= 1500, `${file} 超过 1500 行上限（当前 ${lines} 行）`);
  }
});
