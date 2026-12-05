import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RPC_METHODS } from "../src/shared/protocol";

function readAllFiles(dir: string, extFilter: string[]): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...readAllFiles(full, extFilter));
    } else if (extFilter.some((ext) => name.endsWith(ext))) {
      out.push({ path: full, content: readFileSync(full, "utf8") });
    }
  }
  return out;
}

test("前后端 1:1 双向契约与安全/视觉规范边界", () => {
  const root = process.cwd();
  const routerSource = readFileSync(join(root, "src", "backend", "rpc-router.ts"), "utf8");
  const preloadSource = readFileSync(join(root, "src", "main", "preload.ts"), "utf8");
  const desktopApiSource = readFileSync(join(root, "src", "renderer", "lib", "desktop-api.ts"), "utf8");
  const rendererFiles = readAllFiles(join(root, "src", "renderer"), [".ts", ".tsx"]);
  const backendFiles = readAllFiles(join(root, "src", "backend"), [".ts"]);
  const rendererAll = rendererFiles.map((f) => f.content).join("\n");

  // 1. 每个共享 RPC 方法在后端路由与前端 UI 中均必须有 1:1 对应实现与调用
  for (const method of RPC_METHODS) {
    assert.ok(
      routerSource.includes(`case "${method}":`),
      `后端 rpc-router.ts 缺少对 ${method} 的处理`,
    );
    assert.ok(
      rendererAll.includes(`"${method}"`),
      `前端渲染层没有任何地方调用 RPC 方法 ${method}`,
    );
  }

  // 2. 前端调用的所有 callRpc(...) 都必须存在于 RPC_METHODS 白名单内
  const rpcCallMatches = [...rendererAll.matchAll(/callRpc\(\s*["']([^"']+)["']/gu)];
  assert.ok(rpcCallMatches.length >= RPC_METHODS.length);
  for (const m of rpcCallMatches) {
    assert.ok(
      (RPC_METHODS as readonly string[]).includes(m[1]),
      `前端调用了未在 protocol.ts 声明的 RPC 方法: ${m[1]}`,
    );
  }

  // 3. Preload 暴露的桥接方法必须全部被 desktop-api.ts 消费，零闲置 IPC
  for (const bridgeMethod of ["rpc", "subscribeStream", "setNativeTheme", "pickDirectory"]) {
    assert.ok(preloadSource.includes(bridgeMethod), `preload.ts 缺少方法 ${bridgeMethod}`);
    assert.ok(desktopApiSource.includes(bridgeMethod), `desktop-api.ts 未使用方法 ${bridgeMethod}`);
  }

  // 4. 安全、通用化与微标排版规范：不得触碰 sqlite/子进程，不得硬编码私人 /Users/，渲染源码禁止间隔号 ·
  for (const file of rendererFiles) {
    assert.doesNotMatch(file.content, /node:sqlite|DatabaseSync|child_process|security\s+find-generic-password/u);
    assert.equal(
      file.content.includes("\u00b7"),
      false,
      `${file.path} 禁止包含间隔号 · (U+00B7)`,
    );
  }
  for (const file of [...rendererFiles, ...backendFiles]) {
    assert.doesNotMatch(file.content, /\/Users\/[A-Za-z0-9_.-]+/u, `${file.path} 不可硬编码个人绝对路径`);
  }
});
