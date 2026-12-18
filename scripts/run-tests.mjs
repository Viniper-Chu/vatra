// 单元/契约/架构门禁测试的唯一入口：清理旧编译产物 → 编译后端与测试 → node --test。
// 不依赖 vite 渲染层构建与图标生成，任何平台均可运行；渲染层由 `npm run typecheck` 覆盖。
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const outDir = join(root, "开发维护", "运行残留", "test-build");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

// 删除旧产物，避免已删除/改名的测试以陈旧 JS 继续运行。
rmSync(outDir, { recursive: true, force: true });
run(process.execPath, [tsc, "-p", "tsconfig.node.json"]);
run(process.execPath, [tsc, "-p", "tsconfig.tests.json"]);

const testDir = join(outDir, "tests");
const files = readdirSync(testDir)
  .filter((f) => f.endsWith(".test.js"))
  .sort()
  .map((f) => join(testDir, f));
run(process.execPath, ["--test", ...process.argv.slice(2), ...files]);
