import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import * as ts from "typescript";

const ROOT = process.cwd();
const SRC_ROOT = resolve(ROOT, "src");

function walkFiles(dir: string, exts: ReadonlySet<string>): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (st.isFile()) {
      const ext = entry.slice(entry.lastIndexOf("."));
      if (exts.has(ext) && !entry.endsWith(".d.ts")) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

function layerOf(filePath: string): "shared" | "backend" | "main" | "renderer" | "other" {
  const rel = relative(SRC_ROOT, filePath).split(/[\\/]/u)[0];
  if (rel === "shared" || rel === "backend" || rel === "main" || rel === "renderer") return rel;
  return "other";
}

function extractModuleSpecs(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
  for (const m of source.matchAll(re)) {
    if (m[1]) specs.push(m[1]);
  }
  const dynRe = /\bimport\(["']([^"']+)["']\)/gu;
  for (const m of source.matchAll(dynRe)) {
    if (m[1]) specs.push(m[1]);
  }
  const reqRe = /\brequire\(["']([^"']+)["']\)/gu;
  for (const m of source.matchAll(reqRe)) {
    if (m[1]) specs.push(m[1]);
  }
  return specs;
}

function resolveTsImport(fromFile: string, spec: string, knownFiles: ReadonlySet<string>): string | null {
  const normalizedSpec = spec.replace(/\.js$/u, "");
  const base = resolve(dirname(fromFile), normalizedSpec);
  const candidates = [
    resolve(dirname(fromFile), spec),
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

test("分层依赖单向（含 renderer/state 与 main 隔离）、全相对路径可解析、零循环依赖与零非桶重导出", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const fileSet = new Set(tsFiles);
  const adj = new Map<string, string[]>();
  const layerErrors: string[] = [];
  const unresolvedImports: string[] = [];
  const shimViolations: string[] = [];

  const forbiddenNodeOrElectron = new Set([
    "fs",
    "path",
    "os",
    "crypto",
    "child_process",
    "sqlite",
    "http",
    "https",
    "net",
    "electron",
  ]);
  const allowedBarrels = new Set(["src/shared/protocol.ts"]);

  for (const file of tsFiles) {
    const srcLayer = layerOf(file);
    const relFromRoot = relative(ROOT, file).replace(/\\/gu, "/");
    const content = readFileSync(file, "utf8");
    const edges: string[] = [];

    if (!allowedBarrels.has(relFromRoot)) {
      const reexportRe = /(?:^|\n)\s*export\s+(?:\*|\{[^}]+\})\s+from\s+["']([^"']+)["']/gu;
      for (const m of content.matchAll(reexportRe)) {
        shimViolations.push(`${relFromRoot} 禁止非桶模块重导出: ${m[0].trim()}`);
      }
      const importedNames = new Set<string>();
      for (const m of content.matchAll(/(?:^|\n)\s*import\s+(?:type\s+)?(?:\{([^}]+)\}|([A-Za-z_$][\w$]*))/gu)) {
        if (m[2]) importedNames.add(m[2]);
        if (m[1]) {
          for (const part of m[1].split(",")) {
            const clean = part.trim().replace(/^type\s+/u, "");
            const alias = clean.split(/\s+as\s+/u).at(-1)?.trim();
            if (alias) importedNames.add(alias);
          }
        }
      }
      for (const m of content.matchAll(/(?:^|\n)\s*export\s*\{([^}]+)\}\s*;?(?=\s*(?:\n|$))/gu)) {
        for (const part of m[1]!.split(",")) {
          const clean = part.trim().replace(/^type\s+/u, "");
          const local = clean.split(/\s+as\s+/u)[0]?.trim();
          if (local && importedNames.has(local)) {
            shimViolations.push(`${relFromRoot} 禁止裸 export { ${local} } 二次重导出导入符号`);
          }
        }
      }
    }

    for (const spec of extractModuleSpecs(content)) {
      if (spec.startsWith(".")) {
        if (/\.(?:css|scss|svg|png|json)$/iu.test(spec)) continue;
        const target = resolveTsImport(file, spec, fileSet);
        if (!target) {
          unresolvedImports.push(`${relFromRoot} -> ${spec}`);
          continue;
        }
        edges.push(target);
        const dstLayer = layerOf(target);
        const targetRel = relative(ROOT, target).replace(/\\/gu, "/");

        if (srcLayer === "shared" && dstLayer !== "shared") {
          layerErrors.push(`${relFromRoot} -> ${targetRel} (shared 层不得依赖 ${dstLayer})`);
        } else if (srcLayer === "backend" && (dstLayer === "renderer" || dstLayer === "main")) {
          layerErrors.push(`${relFromRoot} -> ${targetRel} (backend 层不得依赖 ${dstLayer})`);
        } else if (srcLayer === "renderer" && (dstLayer === "backend" || dstLayer === "main")) {
          layerErrors.push(`${relFromRoot} -> ${targetRel} (renderer 层不得依赖 ${dstLayer})`);
        } else if (srcLayer === "main" && dstLayer === "renderer") {
          layerErrors.push(`${relFromRoot} -> ${targetRel} (main 层不得依赖 renderer)`);
        } else if (
          relFromRoot.startsWith("src/renderer/state/") &&
          targetRel.startsWith("src/renderer/components/")
        ) {
          layerErrors.push(`${relFromRoot} -> ${targetRel} (renderer/state 不得依赖 renderer/components)`);
        }
      } else if (
        (srcLayer === "shared" || srcLayer === "renderer") &&
        (spec.startsWith("node:") || forbiddenNodeOrElectron.has(spec))
      ) {
        layerErrors.push(`${relFromRoot} 不得引入 Node/Electron 模块: ${spec}`);
      }
    }

    adj.set(file, [...new Set(edges)].sort());
  }

  assert.deepEqual(unresolvedImports, [], `发现无法解析的相对模块导入:\n${unresolvedImports.join("\n")}`);
  assert.deepEqual(shimViolations, [], `发现违规兼容重导出 shim:\n${shimViolations.join("\n")}`);
  assert.deepEqual(layerErrors, [], `发现跨层越界依赖:\n${layerErrors.join("\n")}`);

  let counter = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];

  function strongconnect(v: string): void {
    indices.set(v, counter);
    lowlink.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      const hasSelfLoop = (adj.get(v) ?? []).includes(v);
      if (scc.length > 1 || hasSelfLoop) {
        cycles.push(scc.map((p) => relative(ROOT, p)).sort());
      }
    }
  }

  for (const file of tsFiles) {
    if (!indices.has(file)) strongconnect(file);
  }

  assert.deepEqual(
    cycles,
    [],
    `发现循环依赖环（SCC > 1）:\n${cycles.map((c) => c.join(" <-> ")).join("\n")}`,
  );
});

test("代码行数上限（TS/TSX <= 1250、CSS <= 1500）、Vatra 品牌归一与遗留清零门禁", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const cssFiles = walkFiles(SRC_ROOT, new Set([".css"]));
  const scriptFiles = walkFiles(resolve(ROOT, "scripts"), new Set([".ts", ".js", ".mjs", ".py"]));
  const skillFiles = walkFiles(resolve(ROOT, "skills"), new Set([".md", ".ts", ".js", ".py"]));

  const oversized: string[] = [];
  for (const f of tsFiles) {
    const lines = readFileSync(f, "utf8").split(/\r?\n/u).length;
    if (lines > 1250) oversized.push(`${relative(ROOT, f)}: ${lines} 行 (> 1250)`);
  }
  for (const f of cssFiles) {
    const lines = readFileSync(f, "utf8").split(/\r?\n/u).length;
    if (lines > 1500) oversized.push(`${relative(ROOT, f)}: ${lines} 行 (> 1500)`);
  }
  assert.deepEqual(oversized, [], `存在超出单文件行数上限的模块:\n${oversized.join("\n")}`);

  const legacyVatreWhitelist = new Set<string>([]);

  const legacyHits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (/stage[345]/iu.test(content)) legacyHits.push(`${rel} 含 stage3/4/5`);
    if (/CLAUDE\.md/u.test(content)) legacyHits.push(`${rel} 含 CLAUDE.md`);
    if (layerOf(f) === "renderer" && content.includes("\u00b7")) {
      legacyHits.push(`${rel} 含 U+00B7 中圆点`);
    }
  }
  for (const f of [...tsFiles, ...cssFiles, ...scriptFiles, ...skillFiles]) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (/lark-/u.test(content)) legacyHits.push(`${rel} 含 lark- 残留`);
    if (/\/Users\/[A-Za-z0-9_.-]+/u.test(content)) {
      legacyHits.push(`${rel} 含硬编码 /Users/<name>`);
    }
    if (!legacyVatreWhitelist.has(rel) && /vatre/iu.test(content)) {
      legacyHits.push(`${rel} 含未列入迁移白名单的 vatre 旧名残留`);
    }
    if (/retire-viniper|start_viniper|viniper_desktop/iu.test(content)) {
      legacyHits.push(`${rel} 含已退役的 viniper 桌面/脚本引用`);
    }
  }

  assert.deepEqual(legacyHits, [], `违反清零门禁:\n${legacyHits.join("\n")}`);
});

test("单一权威实现门禁：错误文案归一只经 shared/errors.errorMessage", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const canonical = "src/shared/errors.ts";
  const hits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === canonical) continue;
    const content = readFileSync(f, "utf8");
    if (/instanceof\s+Error\s*\?\s*[A-Za-z_$][\w$]*\.message\b/u.test(content)) {
      hits.push(`${rel} 手写 "x instanceof Error ? x.message : ..."，请改用 errorMessage()`);
    }
  }
  assert.deepEqual(hits, [], `发现平行错误文案实现:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：工具展示分类只在 shared/tool-taxonomy 定义", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const canonical = "src/shared/tool-taxonomy.ts";
  const forbidden: Array<[RegExp, string]> = [
    [/===\s*"write_file"\s*\|\|\s*[\w.]+\s*===\s*"edit_file"/u, "FILE_MUTATE_TOOLS"],
    [/!==\s*"write_file"\s*&&\s*[\w.]+\s*!==\s*"edit_file"/u, "FILE_MUTATE_TOOLS"],
    [/===\s*"search_text"\s*\|\|\s*[\w.]+\s*===\s*"search_question_bank"/u, "SEARCH_TOOLS"],
    [/new Set\(\[[^\]]*"write_file"[^\]]*"edit_file"/u, "FILE_MUTATE_TOOLS"],
    [/new Set\(\[[^\]]*"job_start"[^\]]*"job_kill"/u, "SHELL_TOOLS"],
    [/new Set\(\[[^\]]*"list_sessions"[^\]]*"send_session_message"/u, "SESSION_TOOLS"],
    [/new Set\(\[[^\]]*"update_steps"[^\]]*"ask_user_question"/u, "HIDDEN_ORCHESTRATION_TOOLS"],
  ];
  const hits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === canonical) continue;
    const content = readFileSync(f, "utf8");
    for (const [re, replacement] of forbidden) {
      if (re.test(content)) hits.push(`${rel} 手写工具分类，请改用 tool-taxonomy.${replacement}`);
    }
  }
  assert.deepEqual(hits, [], `发现平行工具分类定义:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：文件变更推导只在 shared/file-changes 实现", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const canonical = "src/shared/file-changes.ts";
  const hits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === canonical) continue;
    const content = readFileSync(f, "utf8");
    if (/fileActionKind\s*\?\?\s*\(\s*[\w.]+\s*===\s*"write_file"/u.test(content)) {
      hits.push(`${rel} 手写改写动作推导，请改用 mutationAction()`);
    }
    if (/!FILE_MUTATE_TOOLS\.has\([\w.]+\)\)\s*continue;[\s\S]{0,200}args\.path/u.test(content)) {
      hits.push(`${rel} 手写改写路径推导，请改用 mutatedFilePath() / collectChangedFiles()`);
    }
  }
  assert.deepEqual(hits, [], `发现平行文件变更推导:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：数据目录、~ 展开与工作区扫描忽略目录各只有一处实现", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const hits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (rel !== "src/backend/data-dir.ts" && /env\.VATRA_DATA_DIR|getPath\("userData"\)\s*;|"Application Support"/u.test(content)) {
      hits.push(`${rel} 自行决定数据目录，请改用 data-dir.resolveDataDir()`);
    }
    if (rel.startsWith("src/backend/") && rel !== "src/backend/real-path.ts") {
      if (/startsWith\(\s*"~\/"\s*\)/u.test(content)) hits.push(`${rel} 手写 ~ 展开，请改用 real-path.expandHomePath()`);
    }
    if (rel.startsWith("src/backend/") && rel !== "src/backend/workspace-tools.ts") {
      if (/new Set\(\[[^\]]*"node_modules"[^\]]*\]\)/u.test(content)) {
        hits.push(`${rel} 自定义扫描忽略目录，请改用 WORKSPACE_SCAN_IGNORED_DIRS`);
      }
    }
  }
  assert.deepEqual(hits, [], `发现平行基础设施实现:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：直接驱动厂商流只允许在主对话循环与 runtime/model-step", () => {
  const tsFiles = walkFiles(resolve(SRC_ROOT, "backend"), new Set([".ts"]));
  // 主对话需逐事件推流（turn-runner）；其余后台模型调用一律经 runtime/model-step。
  const allowed = new Set([
    "src/backend/runtime/model-step.ts",
    "src/backend/runtime/turn-runner.ts",
  ]);
  const hits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (allowed.has(rel) || rel.startsWith("src/backend/providers/")) continue;
    if (/\.stream\(\s*\{/u.test(readFileSync(f, "utf8"))) {
      hits.push(`${rel} 直接调用 adapter.stream，请改用 runtime/model-step 的 collectModelStep / runSingleShotCompletion`);
    }
  }
  assert.deepEqual(hits, [], `发现平行的单步补全实现:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：轮内压缩一律经 runtime-helpers.compactPhaseInFlight", () => {
  const hits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "backend", "runtime"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/backend/runtime/runtime-helpers.ts") continue;
    if (/\bctx\.compactInFlightIfNeeded\b/u.test(readFileSync(f, "utf8"))) {
      hits.push(`${rel} 直接调用 ctx.compactInFlightIfNeeded，请改用 compactPhaseInFlight`);
    }
  }
  assert.deepEqual(hits, [], `发现平行的轮内压缩处理:\n${hits.join("\n")}`);
});

test("单一权威来源门禁：更新仓库默认值只在 DEFAULT_APP_SETTINGS 中声明", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/shared/protocol/domain-types.ts") continue;
    if (readFileSync(f, "utf8").includes('"Viniper-Chu/vatra"')) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 DEFAULT_APP_SETTINGS.updateRepo:\n${hits.join("\n")}`);
});

test("单一权威来源门禁：测试临时目录一律经 tests/helpers/scratch-dir", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(ROOT, "tests"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "tests/helpers/scratch-dir.ts" || rel === "tests/architecture-governance.test.ts") continue;
    if (/"开发维护"\s*,\s*"运行残留"/u.test(readFileSync(f, "utf8"))) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 SCRATCH_ROOT / scratchPath:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：RPC 层读取会话并判空一律经 requireSessionSummary", () => {
  const hits: string[] = [];
  const handRolled = /getSessionSummary\([^)]*\);\s*if \(!\w+\)\s*throw new Error\("会话不存在。"\)/u;
  for (const f of walkFiles(join(SRC_ROOT, "backend", "rpc"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/backend/rpc/context.ts") continue;
    if (handRolled.test(readFileSync(f, "utf8"))) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 rpc/context.requireSessionSummary:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：枚举成员判定一律经 isOneOf / parseEffortName", () => {
  const owners = new Set(["src/shared/protocol/domain-types.ts", "src/shared/model-presets.ts"]);
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (owners.has(rel)) continue;
    if (/as readonly string\[\]\)\.includes\(/u.test(readFileSync(f, "utf8"))) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 isOneOf(枚举表, 值):\n${hits.join("\n")}`);
});

test("单一权威实现门禁：工作区路径展示形式一律取 resolveWorkspaceTarget().displayPath", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "backend"), new Set([".ts"]))) {
    if (/(\w+)\.insideWorkspace \? \1\.relativePath : \1\.absPath/u.test(readFileSync(f, "utf8"))) {
      hits.push(relative(ROOT, f).replace(/\\/gu, "/"));
    }
  }
  assert.deepEqual(hits, [], `请改用 displayPath:\n${hits.join("\n")}`);
});

test("单一权威来源门禁：Token 估算与上下文预算常量只在 shared/token-estimator", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/shared/token-estimator.ts" || rel === "src/shared/model-presets.ts") continue;
    const text = readFileSync(f, "utf8");
    if (/ascii \/ 3\.8|\?\? 65536\b|\* 0\.75\)/u.test(text)) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 shared/token-estimator 的估算函数与预算常量:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：工具整数参数夹取一律经 tools/int-arg.clampIntArg", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel.startsWith("src/backend/db/")) continue;
    if (/Math\.min\([^;]*Math\.max\([^;]*Number\([^;]*\?\?/u.test(readFileSync(f, "utf8"))) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请用 IntArgSpec + clampIntArg，让 schema 描述与夹取共用一份规格:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：会话访问修改经 session-access，默认标题只在协议中声明", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const text = readFileSync(f, "utf8");
    if (rel !== "src/backend/session-access.ts" && rel !== "src/backend/db.ts" && /\.updateSessionAccess\(/u.test(text)) {
      hits.push(`${rel}：请改用 updateSessionAccessChecked（含沙盒与目录校验、批准重置）`);
    }
    if (rel !== "src/shared/protocol/domain-types.ts" && text.includes('"新对话"')) {
      hits.push(`${rel}：请改用 DEFAULT_SESSION_TITLE`);
    }
  }
  assert.deepEqual(hits, []);
});

test("单一权威实现门禁：渲染层写回会话摘要一律校验会话 id", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "renderer"), new Set([".ts", ".tsx"]))) {
    if (/prev \? \{ \.\.\.prev, summary: [\w.]+ \}/u.test(readFileSync(f, "utf8"))) hits.push(relative(ROOT, f).replace(/\\/gu, "/"));
  }
  assert.deepEqual(hits, [], `请改用 withSessionSummary / replaceSessionSummary:\n${hits.join("\n")}`);
});

test("单一权威来源门禁：主题强调色在令牌层之外一律经 --accent-rgb", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "renderer"), new Set([".css"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel.endsWith("01-tokens-layout-chat.css")) continue;
    if (/rgba\((37, ?75, ?133|99, ?149, ?245)\b/u.test(readFileSync(f, "utf8"))) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 rgba(var(--accent-rgb), α):\n${hits.join("\n")}`);
});

test("单一权威实现门禁：文档写入工具清单只在 tool-metadata 声明", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/backend/tools/tool-metadata.ts") continue;
    if (/\[\s*"math_doc_manage",\s*"math_generate_plot"/u.test(readFileSync(f, "utf8"))) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 DOCUMENT_WRITE_TOOLS:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：内置引擎启用判定经 tools/builtin-engines，SymPy 解析前必经安全闸", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const text = readFileSync(f, "utf8");
    if (rel !== "src/backend/tools/builtin-engines.ts" && /builtinId === [^&|\n]+&& s\.enabled/u.test(text)) {
      hits.push(`${rel}：请改用 isBuiltinEngineEnabled / isToolEngineEnabled`);
    }
    for (const m of text.matchAll(/parse_expr\(([^,)]*)/gu)) {
      if (!m[1]!.trim().startsWith("assert_safe_math(")) hits.push(`${rel}：parse_expr 的输入须先经 assert_safe_math`);
    }
  }
  assert.deepEqual(hits, []);
});

test("渲染层安全门禁：dangerouslySetInnerHTML 不得以 || / ?? 回退到原始文本", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "renderer"), new Set([".tsx", ".ts"]))) {
    if (/dangerouslySetInnerHTML=\{\{\s*__html:[^}]*(\|\||\?\?)/u.test(readFileSync(f, "utf8"))) {
      hits.push(relative(ROOT, f).replace(/\\/gu, "/"));
    }
  }
  assert.deepEqual(hits, [], `渲染结果为空时请按纯文本显示:\n${hits.join("\n")}`);
});

test("工具活动分类唯一来源：改写 / 联网判定只在 shared/tool-taxonomy", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/shared/tool-taxonomy.ts") continue;
    const text = readFileSync(f, "utf8");
    if (/name === "code_intelligence" && \w+\.riskLevel|name === "web_search" \|\| \w+\.name === "web_fetch"|"code_intelligence"[^;\n]*(?:===|!==) "multi_edit"/u.test(text)) hits.push(rel);
  }
  assert.deepEqual(hits, [], `请改用 isFileEditCall / isFileEditAction / isExplorationCall / WEB_TOOLS / WEB_ACTIVITY_TOOLS:\n${hits.join("\n")}`);
});

test("PDF 页面预览唯一渲染规则：get_pixmap → data URL 只在 pdf-preview-py", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "backend"), new Set([".ts"]))) {
    if (/b64encode\(pix\.tobytes/u.test(readFileSync(f, "utf8")) && !f.endsWith("pdf-preview-py.ts")) {
      hits.push(relative(ROOT, f).replace(/\\/gu, "/"));
    }
  }
  assert.deepEqual(hits, [], `请嵌入 PY_PDF_PAGE_PREVIEW 并调用 page_preview_data_url / pixmap_data_url:\n${hits.join("\n")}`);
});

test("工具 action / 路径参数唯一解析：后端不得手写转换", () => {
  const hits: string[] = [];
  for (const f of walkFiles(join(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const text = readFileSync(f, "utf8");
    if (/String\(\s*[\w.]*\.action\b|\.action === "string"/u.test(text)) hits.push(relative(ROOT, f).replace(/\\/gu, "/"));
    // 扩展工具路径参数同理（内置 read_file 等在 workspace-tools 内两侧同用 String(path)；tool-metadata 的展示标签除外）
    if (!/workspace-tools\.ts$|tool-metadata\.ts$/u.test(f) && /String\([^)]*\.(?:path|filePath|outputPath|outputDir|cropImagePath)\b/u.test(text)) {
      hits.push(`${relative(ROOT, f).replace(/\\/gu, "/")}（路径参数请用 toolPathArg）`);
    }
  }
  assert.deepEqual(hits, [], `请改用 shared/tool-taxonomy 的 toolAction(name, args):\n${hits.join("\n")}`);
});

test("最小公开接口门禁：导出符号必须被其它模块或测试引用（协议契约除外）", () => {
  const srcFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const testFiles = walkFiles(resolve(ROOT, "tests"), new Set([".ts"]));
  const contents = new Map<string, string>([...srcFiles, ...testFiles].map((f) => [f, readFileSync(f, "utf8")]));
  const exportRe =
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gmu;
  const unreferenced: string[] = [];
  for (const file of srcFiles) {
    const rel = relative(ROOT, file).replace(/\\/gu, "/");
    if (rel.startsWith("src/shared/protocol/") || rel === "src/shared/protocol.ts") continue;
    for (const m of contents.get(file)!.matchAll(exportRe)) {
      const name = m[1];
      const ref = new RegExp(`\\b${name.replace(/\$/gu, "\\$")}\\b`, "u");
      let used = false;
      for (const [other, text] of contents) {
        if (other !== file && ref.test(text)) {
          used = true;
          break;
        }
      }
      if (!used) unreferenced.push(`${rel}: ${name}`);
    }
  }
  assert.deepEqual(
    unreferenced,
    [],
    `以下导出无任何外部引用——若已无用请删除，若仅模块内部使用请去掉 export:\n${unreferenced.join("\n")}`,
  );
});

test("样式死规则门禁：样式表中的类名必须在渲染层代码中出现", () => {
  const rendererRoot = resolve(SRC_ROOT, "renderer");
  const cssFiles = walkFiles(rendererRoot, new Set([".css"]));
  const code = [
    ...walkFiles(rendererRoot, new Set([".ts", ".tsx", ".html"])),
    resolve(SRC_ROOT, "main", "main.ts"),
  ]
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  // 由第三方库在运行时生成的类名（代码高亮、KaTeX/MathML）与通用状态修饰类不要求出现在源码中。
  const externalClass = /^(?:hljs-|katex|mfrac|is-|has-)/u;
  // 源码中以模板/拼接动态生成的类名前缀，如 `v-tone-${x}` 或 "v-tone-" + x。
  const dynamicPrefixes = [...code.matchAll(/["'`]([a-z][\w-]*-)["'`]?\s*(?:\+|\$\{)/gu)].map((m) => m[1]);
  const dead: string[] = [];
  for (const f of cssFiles) {
    const css = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    const classes = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/gu)].map((m) => m[1]));
    for (const c of classes) {
      if (externalClass.test(c) || dynamicPrefixes.some((p) => c.startsWith(p))) continue;
      if (!new RegExp(`(^|[^\\w-])${c}($|[^\\w-])`, "u").test(code)) {
        dead.push(`${relative(ROOT, f)}: .${c}`);
      }
    }
  }
  assert.deepEqual(dead, [], `样式表中存在渲染层从未使用的类名（请删除对应规则）:\n${dead.join("\n")}`);
});

test("单一权威实现门禁：新建 ChatMessage 一律经 shared/chat-message.createChatMessage", () => {
  const tsFiles = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const hits: string[] = [];
  for (const f of tsFiles) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/shared/chat-message.ts") continue;
    // 含 role 字面量且手写空 thinkingSegments 的对象字面量 = 手工拼装新消息（对已有消息 {...m} 重置字段不受限）。
    if (/role:\s*"(?:user|assistant)",(?:(?!\.\.\.[a-zA-Z])[\s\S]){0,600}?thinkingSegments:\s*\[\]/u.test(readFileSync(f, "utf8"))) {
      hits.push(`${rel} 手工拼装 ChatMessage，请改用 createChatMessage()`);
    }
  }
  assert.deepEqual(hits, [], `发现平行的消息构造:\n${hits.join("\n")}`);
});

test("源码不含个人工具目录（AGENTS.md；P-1/P-3 决定：个人环境经 VATRA_PYTHON / VATRA_STT_PYTHON 指定）", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const content = readFileSync(f, "utf8");
    if (/["']\.hermes["']|python-default-\d|\/Users\/[a-z]/u.test(content)) {
      hits.push(relative(ROOT, f).replace(/\\/gu, "/"));
    }
  }
  assert.deepEqual(hits, [], `发现个人目录硬编码:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：本地连接判定只经 net-policy.isLocalConnectionEndpoint（P-9 决定）", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/backend/net-policy.ts") continue;
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/isLoopbackUrl\(/u.test(line) && /isLocal\b|requiresApiKey/u.test(line)) hits.push(`${rel}:${i + 1}`);
    });
  }
  assert.deepEqual(hits, [], `发现手写本地连接口径，请改用 isLocalConnectionEndpoint:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：界面耗时与 K 换算只经 shared/display-units（P-8 决定）", () => {
  const hits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "renderer"), new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (/toFixed\(\d\)\}s`|\/ 1024\)\}K|\/ 1_?000\)\.toFixed\(\d\)\}K/u.test(content)) hits.push(rel);
  }
  assert.deepEqual(hits, [], `发现手写耗时 / K 换算，请改用 display-units:\n${hits.join("\n")}`);
});

test("git 调用一律经 git-env.withGitSafetyEnv 加固（禁止隐式裸仓库）", () => {
  const hits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    const gitCalls = content.match(/(?:execFile(?:Sync|Async)?|spawn(?:Sync)?)\(\s*"git"/gu)?.length ?? 0;
    const shellSpawns = /spawn\(spawnCmd|spawn\(shellBin/u.test(content) ? 1 : 0;
    const guarded = content.match(/(?:withGitSafetyEnv|agentCommandEnv)\(/gu)?.length ?? 0;
    if (gitCalls + shellSpawns > guarded) hits.push(`${rel}: ${gitCalls + shellSpawns} 处 git / shell 调用，仅 ${guarded} 处加固`);
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("单一权威来源门禁：RPC 参数形状只在 rpc-contract 声明，其余一律用 RpcParams 派生", () => {
  const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  /** 类型字面量 → 归一化成员集合；含方法 / 索引签名等非普通属性的不参与比较。 */
  const shapeOf = (node: ts.TypeLiteralNode, without?: string): string | null => {
    const parts: string[] = [];
    for (const m of node.members) {
      if (!ts.isPropertySignature(m) || !m.type) return null;
      if (m.name.getText() === without) continue;
      parts.push(`${m.name.getText()}${m.questionToken ? "?" : ""}:${m.type.getText().replace(/\s+/gu, "")}`);
    }
    return parts.length >= 3 ? parts.sort().join(";") : null;
  };
  const visitLiterals = (node: ts.Node, fn: (lit: ts.TypeLiteralNode) => void) => {
    if (ts.isTypeLiteralNode(node)) fn(node);
    ts.forEachChild(node, (c) => visitLiterals(c, fn));
  };

  const contract = new Map<string, string>();
  const contractFile = resolve(SRC_ROOT, "shared", "protocol", "rpc-contract.ts");
  visitLiterals(parse(contractFile), (lit) => {
    if (!ts.isPropertySignature(lit.parent) || lit.parent.name.getText() !== "params") return;
    const method = (lit.parent.parent.parent as ts.PropertySignature).name.getText();
    for (const without of [undefined, "sessionId", "projectId"]) {
      const shape = shapeOf(lit, without);
      if (shape) contract.set(shape, method);
    }
  });
  assert.ok(contract.size > 20, "未能从 rpc-contract 解析出参数形状");

  const copies: string[] = [];
  for (const file of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    if (file.includes(join("shared", "protocol"))) continue;
    const source = parse(file);
    visitLiterals(source, (lit) => {
      const method = contract.get(shapeOf(lit) ?? "");
      if (!method) return;
      const line = source.getLineAndCharacterOfPosition(lit.getStart()).line + 1;
      copies.push(`${relative(ROOT, file)}:${line} 应为 RpcParams<${method}>`);
    });
  }
  assert.deepEqual(copies, [], `手写了 RPC 参数形状的副本:\n${copies.join("\n")}`);
});

test("单一权威实现门禁：file:// 地址拼接只在 shared/file-url，网页地址判定只经 browser-url.isWebUrl", () => {
  const offenders: string[] = [];
  for (const file of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(SRC_ROOT, file).replace(/\\/gu, "/");
    const src = readFileSync(file, "utf8");
    if (rel !== "shared/file-url.ts" && /`file:\/\/\$\{|["']file:\/\/["']\s*\+|\bencodeURI\(/u.test(src)) offenders.push(`${rel}: 手写 file:// 地址`);
    if (rel !== "shared/browser-url.ts" && /\/\^https\?:(?:\\\/\\\/|\$)\/i?u\.test\(/u.test(src)) offenders.push(`${rel}: 手写网页地址判定`);
  }
  assert.deepEqual(offenders, []);
});

test("单一权威实现门禁：开关控件只在 components/Switch 渲染", () => {
  const offenders = walkFiles(resolve(SRC_ROOT, "renderer"), new Set([".tsx"]))
    .filter((f) => !f.endsWith(`${join("components", "Switch.tsx")}`))
    .filter((f) => /role="switch"|v-switch/u.test(readFileSync(f, "utf8")))
    .map((f) => relative(ROOT, f));
  assert.deepEqual(offenders, []);
});

test("单一权威实现门禁：中断检查用 signal.throwIfAborted，事务只经 inTransaction 开启", () => {
  const files = walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]));
  const hits = (re: RegExp, allow: string[]) =>
    files
      .filter((f) => !allow.some((a) => f.endsWith(a)))
      .filter((f) => re.test(readFileSync(f, "utf8")))
      .map((f) => relative(ROOT, f));
  assert.deepEqual(hits(/\.aborted\)\s*\{?\s*throw new DOMException/u, []), []);
  assert.deepEqual(hits(/["'`]BEGIN\b/u, [join("db", "transaction.ts")]), []);
});

test("单一权威实现门禁：本轮执行模型只在 resolveSessionExecutionTarget 决定", () => {
  const offenders = walkFiles(resolve(SRC_ROOT, "backend"), new Set([".ts"]))
    .filter((f) => /dualModelEnabled\s*\?\s*[\w.]*executor(?:ModelId|ReasoningEffort)/u.test(readFileSync(f, "utf8")))
    .map((f) => relative(ROOT, f));
  assert.deepEqual(offenders, [], "请使用执行目标的 modelId / reasoningEffort");
});

test("Electron 导航拦截三事件完备（主窗口与内置浏览器访客页）", () => {
  const hits: string[] = [];
  for (const rel of ["src/main/main.ts", "src/main/browser-guest.ts"]) {
    const content = readFileSync(resolve(ROOT, rel), "utf8");
    for (const ev of ['"will-navigate"', '"will-frame-navigate"', '"will-redirect"']) {
      if (!content.includes(ev)) hits.push(`${rel} 缺少导航守卫事件 ${ev}`);
    }
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("单一权威实现门禁：行级 LCS Diff 算法只在 shared/unified-diff 实现", () => {
  const hits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (rel === "src/shared/unified-diff.ts") continue;
    if (/new (?:Uint32Array|Int32Array)\(\s*\(m \+ 1\) \* /u.test(readFileSync(f, "utf8"))) {
      hits.push(rel);
    }
  }
  assert.deepEqual(hits, [], `发现平行行级 LCS Diff 实现:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：思考强度回退一律经 nearestSupportedEffort，本地离线错误文案只在 providers/types", () => {
  const effortHits: string[] = [];
  const errorMsgHits: string[] = [];
  for (const f of walkFiles(SRC_ROOT, new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (rel !== "src/shared/model-presets.ts" && /efforts\.includes\([^)]+\)\s*\?/u.test(content)) {
      effortHits.push(rel);
    }
    if (rel !== "src/backend/providers/types.ts" && content.includes("本地模型当前未启动")) {
      errorMsgHits.push(rel);
    }
  }
  assert.deepEqual(effortHits, [], `发现手写思考强度回退，请改用 nearestSupportedEffort:\n${effortHits.join("\n")}`);
  assert.deepEqual(errorMsgHits, [], `发现重复本地离线错误文案，请改用 formatConnectionError:\n${errorMsgHits.join("\n")}`);
});

test("SQLite 仓储边界门禁：node:sqlite 仅允许在 db 层与题库模块导入", () => {
  const allowed = new Set([
    "src/backend/db.ts",
    "src/backend/question-bank.ts",
    "src/backend/shuyanqiao-bridge.ts",
  ]);
  const hits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    if (allowed.has(rel) || rel.startsWith("src/backend/db/")) continue;
    if (/from\s+["']node:sqlite["']/u.test(readFileSync(f, "utf8"))) {
      hits.push(rel);
    }
  }
  assert.deepEqual(hits, [], `发现越界直连 SQLite，请收口到 src/backend/db/:\n${hits.join("\n")}`);
});

test("单一权威实现门禁：SVG 虚线展开只在 svg-dash-py，最小 DOCX 写入只在 minimal-docx-py", () => {
  const dashHits: string[] = [];
  const docxHits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "backend"), new Set([".ts"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (rel !== "src/backend/svg-dash-py.ts" && /def expand_(?:svg_)?dashes/u.test(content)) {
      dashHits.push(rel);
    }
    if (
      rel !== "src/backend/minimal-docx-py.ts" &&
      content.includes("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")
    ) {
      docxHits.push(rel);
    }
  }
  assert.deepEqual(dashHits, [], `发现重复 SVG 虚线展开脚本:\n${dashHits.join("\n")}`);
  assert.deepEqual(docxHits, [], `发现重复最小 DOCX 模板:\n${docxHits.join("\n")}`);
});

test("渲染层富文本单入口门禁：Markdown 渲染与 dangerouslySetInnerHTML 收口至 MarkdownView", () => {
  const mdHits: string[] = [];
  const rawHtmlHits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "renderer"), new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (
      rel !== "src/renderer/components/chat/MarkdownView.tsx" &&
      rel !== "src/renderer/lib/markdown.ts" &&
      /\brenderMarkdownHtml\b/u.test(content)
    ) {
      mdHits.push(rel);
    }
    if (
      rel !== "src/renderer/components/chat/MarkdownView.tsx" &&
      rel !== "src/renderer/components/DerivativeFieldCanvas.tsx" &&
      content.includes("dangerouslySetInnerHTML")
    ) {
      rawHtmlHits.push(rel);
    }
  }
  assert.deepEqual(mdHits, [], `请改用 <MarkdownView>:\n${mdHits.join("\n")}`);
  assert.deepEqual(rawHtmlHits, [], `发现裸 dangerouslySetInnerHTML，请收口到 <MarkdownView>:\n${rawHtmlHits.join("\n")}`);
});

test("渲染层单一时钟与单位格式化门禁：禁止私有 30s 轮询与手写 KB 字节换算", () => {
  const clockHits: string[] = [];
  const byteHits: string[] = [];
  for (const f of walkFiles(resolve(SRC_ROOT, "renderer"), new Set([".ts", ".tsx"]))) {
    const rel = relative(ROOT, f).replace(/\\/gu, "/");
    const content = readFileSync(f, "utf8");
    if (rel !== "src/renderer/lib/relative-clock.ts" && /setInterval\([\s\S]{0,200}?,\s*30_?000\s*\)/u.test(content)) {
      clockHits.push(rel);
    }
    if (/\/\s*1024\)\.(?:toFixed|round)|Math\.round\([^)]*\/\s*1024\)\}\s*KB/u.test(content)) {
      byteHits.push(rel);
    }
  }
  assert.deepEqual(clockHits, [], `请改用 useRelativeClockNow():\n${clockHits.join("\n")}`);
  assert.deepEqual(byteHits, [], `请改用 display-units.formatByteSize():\n${byteHits.join("\n")}`);
});

test("CSS 架构三门禁：令牌单源闭合、零跨文件重复顶层选择器、backdrop-filter 100% 降透明度覆盖", () => {
  const styleDir = resolve(SRC_ROOT, "renderer", "styles");
  const cssFiles = walkFiles(styleDir, new Set([".css"]))
    .map((f) => relative(styleDir, f).replace(/\\/gu, "/"))
    .filter((f) => f !== "vatra.css")
    .sort();
  const stripCssComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//gu, "");
  const splitTopSelectors = (header: string): string[] => {
    const out: string[] = [];
    let depth = 0;
    let cur = "";
    for (const ch of header) {
      if (ch === "(" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "]") depth -= 1;
      if (ch === "," && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  // 允许动态内联 CSS 变量与明确作用域化的字号变量
  const definedVars = new Set<string>(["--v-scroll-dist", "--v-scroll-dur", "--chat-prose-size", "--chat-prose-lh"]);
  const usedVars: Array<{ name: string; file: string }> = [];
  const non01TokenBlocks: string[] = [];
  const topSelectorsByFile = new Map<string, Set<string>>();
  const backdropSelectors: Array<{ file: string; sel: string }> = [];
  const rtSelectors = new Set<string>();

  const scanCss = (css: string, file: string, inAtBlock: boolean, inReducedTransparency: boolean) => {
    let i = 0;
    while (i < css.length) {
      while (i < css.length && /\s/u.test(css[i]!)) i += 1;
      if (i >= css.length) break;
      const brace = css.indexOf("{", i);
      if (brace < 0) break;
      const header = css.slice(i, brace).trim().replace(/\s+/gu, " ");
      let depth = 1;
      let j = brace + 1;
      while (j < css.length && depth > 0) {
        if (css[j] === "{") depth += 1;
        else if (css[j] === "}") depth -= 1;
        j += 1;
      }
      const body = css.slice(brace + 1, j - 1);
      if (header.startsWith("@media")) {
        const isRt = /prefers-reduced-transparency\s*:\s*reduce/iu.test(header);
        scanCss(body, file, true, inReducedTransparency || isRt);
      } else if (header.startsWith("@container") || header.startsWith("@supports")) {
        scanCss(body, file, true, inReducedTransparency);
      } else if (!header.startsWith("@")) {
        const sels = splitTopSelectors(header);
        if (inReducedTransparency && /backdrop-filter\s*:\s*none/iu.test(body)) {
          for (const sel of sels) rtSelectors.add(sel);
        }
        if (!inAtBlock) {
          for (const sel of sels) {
            if (
              file !== "01-tokens-layout-chat.css" &&
              (sel === ":root" || /^html\[data-resolved-theme="(?:light|dark)"\]$/u.test(sel))
            ) {
              non01TokenBlocks.push(`${file}: ${sel}`);
            }
            if (!topSelectorsByFile.has(sel)) topSelectorsByFile.set(sel, new Set());
            topSelectorsByFile.get(sel)!.add(file);
          }
        }
        if (/backdrop-filter\s*:/iu.test(body) && !/backdrop-filter\s*:\s*none/iu.test(body)) {
          for (const sel of sels) backdropSelectors.push({ file, sel });
        }
      }
      i = j;
    }
  };

  const non01VarDefs: string[] = [];
  const allowedScopedVars: Record<string, Set<string>> = {
    "03-settings-nav-brand.css": new Set(["--chat-prose-size", "--chat-prose-lh"]),
    "06-turn-review-telemetry.css": new Set(["--border-hairline"]),
  };

  for (const file of cssFiles) {
    const clean = stripCssComments(readFileSync(join(styleDir, file), "utf8"));
    if (file === "01-tokens-layout-chat.css") {
      for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/gu)) definedVars.add(m[1]!);
    } else {
      const allowed = allowedScopedVars[file];
      for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/gu)) {
        if (!allowed?.has(m[1]!)) non01VarDefs.push(`${file}: ${m[1]}`);
      }
    }
    for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/gu)) usedVars.push({ name: m[1]!, file });
    scanCss(clean, file, false, false);
  }

  const undefinedVars = [...new Set(usedVars.filter((u) => !definedVars.has(u.name)).map((u) => `${u.file}: ${u.name}`))];
  const dupTopSelectors = [...topSelectorsByFile.entries()]
    .filter(([, files]) => files.size > 1)
    .map(([sel, files]) => `${sel} (${[...files].join(", ")})`);
  const uncoveredBackdrop = backdropSelectors
    .filter((b) => !rtSelectors.has(b.sel))
    .map((b) => `${b.file}: ${b.sel}`);

  assert.deepEqual(undefinedVars, [], `发现未定义 CSS 自定义属性:\n${undefinedVars.join("\n")}`);
  assert.deepEqual(non01TokenBlocks, [], `主题令牌块仅允许在 01-tokens-layout-chat.css 定义:\n${non01TokenBlocks.join("\n")}`);
  assert.deepEqual(non01VarDefs, [], `非 01 样式文件不允许新增自定义属性定义:\n${non01VarDefs.join("\n")}`);
  assert.deepEqual(dupTopSelectors, [], `发现跨文件重复顶层选择器:\n${dupTopSelectors.join("\n")}`);
  assert.deepEqual(uncoveredBackdrop, [], `backdrop-filter 未在 prefers-reduced-transparency: reduce 精确覆盖:\n${uncoveredBackdrop.join("\n")}`);
});
