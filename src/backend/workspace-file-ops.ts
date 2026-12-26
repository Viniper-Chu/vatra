import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { VatraRpcMap } from "../shared/protocol";
import { previewWorkspaceOrLocalFile } from "./attachment-parser";
import type { VatraDatabase } from "./db";
import { realpathOfClosestExisting } from "./real-path";
import {
  ensureDefaultAgentWorkspace,
  expandHomePath,
  isCredentialSecretPath,
  resolveWorkspaceTarget,
  searchWorkspaceFiles,
} from "./workspace-tools";

export function handleWorkspaceSearchFiles(
  db: VatraDatabase,
  runningIds: ReadonlySet<string>,
  p: VatraRpcMap["workspace.searchFiles"]["params"],
): VatraRpcMap["workspace.searchFiles"]["result"] {
  let workspaceRoot: string | null = null;
  if (p.sessionId) {
    workspaceRoot = db.getSessionSummary(p.sessionId, runningIds)?.effectiveWorkspaceDir ?? null;
  } else if (p.projectId) {
    workspaceRoot = db.getProject(p.projectId)?.folderPath ?? null;
  }
  const files = workspaceRoot
    ? searchWorkspaceFiles(workspaceRoot, p.query ?? "", p.limit ?? 24)
    : [];
  return { workspaceRoot, files };
}

export function stripFileLocationSuffix(rawPath: string): { cleanPath: string; focusLineRange?: string } {
  const trimmed = rawPath.trim();
  const hashLine = /^(.+?)#L?(\d+(?:-L?\d+)?)$/u.exec(trimmed);
  if (hashLine) {
    return {
      cleanPath: hashLine[1],
      focusLineRange: `L${hashLine[2].replace(/-L/gu, "-")}`,
    };
  }
  const colonLine = /^(.+?):(\d+)(?::\d+)?$/u.exec(trimmed);
  if (colonLine && !/^[A-Za-z]:$/u.test(colonLine[1])) {
    return {
      cleanPath: colonLine[1],
      focusLineRange: `L${colonLine[2]}`,
    };
  }
  return { cleanPath: trimmed };
}

export async function handleWorkspaceFileAction(
  db: VatraDatabase,
  runningIds: ReadonlySet<string>,
  p: VatraRpcMap["workspace.fileAction"]["params"],
): Promise<VatraRpcMap["workspace.fileAction"]["result"]> {
  const summary = p.sessionId ? db.getSessionSummary(p.sessionId, runningIds) : undefined;
  const boundWorkspaceRoot =
    summary?.effectiveWorkspaceDir && existsSync(summary.effectiveWorkspaceDir)
      ? summary.effectiveWorkspaceDir
      : null;
  const workspaceRoot = boundWorkspaceRoot ?? (p.sessionId ? ensureDefaultAgentWorkspace(db.dataDir) : null);
  const { cleanPath, focusLineRange } = stripFileLocationSuffix((p.filePath ?? "").trim().replace(/^@/u, ""));
  const rawInput = cleanPath;
  if (!rawInput) {
    throw new Error("文件路径不能为空。");
  }

  let candidate = expandHomePath(rawInput);
  if (rawInput.startsWith("file://")) {
    try {
      candidate = fileURLToPath(rawInput);
    } catch {
      throw new Error(`无效的文件链接：${rawInput}`);
    }
  }

  let absPath: string;
  if (isAbsolute(candidate)) {
    absPath = realpathOfClosestExisting(resolve(candidate));
    if (workspaceRoot && existsSync(workspaceRoot)) {
      const check = resolveWorkspaceTarget(workspaceRoot, absPath);
      if (check.insideWorkspace && isCredentialSecretPath(check.relativePath)) {
        throw new Error(`出于安全策略，已拦截敏感路径访问：${check.relativePath}`);
      }
      absPath = check.absPath;
    }
  } else {
    if (!workspaceRoot || !existsSync(workspaceRoot)) {
      throw new Error(`当前对话尚未绑定本地工作目录，无法解析相对路径：${candidate}`);
    }
    const check = resolveWorkspaceTarget(workspaceRoot, candidate);
    if (!check.insideWorkspace) {
      throw new Error(`目标路径超出当前工作区边界，已拦截访问：${candidate}`);
    }
    if (isCredentialSecretPath(check.relativePath)) {
      throw new Error(`出于安全策略，已拦截敏感路径访问：${check.relativePath}`);
    }
    absPath = check.absPath;
  }

  if (
    isCredentialSecretPath(absPath) ||
    /^\/(?:etc|private\/etc|System\/Library\/Keychains|Library\/Keychains)(?:\/|$)/iu.test(absPath)
  ) {
    throw new Error(`出于安全策略，已拦截敏感文件访问：${basename(absPath)}`);
  }
  if (!existsSync(absPath)) {
    throw new Error(`找不到目标文件：${candidate}`);
  }
  const st = statSync(absPath);
  if (p.action === "preview" && !st.isFile()) {
    throw new Error(`目标路径不是普通文件：${basename(absPath)}`);
  }
  if (!st.isFile() && !st.isDirectory()) {
    throw new Error(`不支持的路径类型：${basename(absPath)}`);
  }

  if (p.action === "reveal") {
    const child = spawn("/usr/bin/open", ["-R", absPath], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return {
      ok: true,
      absPath,
      name: basename(absPath),
      ext: extname(absPath).toLowerCase(),
      sizeBytes: st.size,
      fileKind: "binary",
    };
  }
  if (p.action === "open") {
    const child = spawn("/usr/bin/open", [absPath], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return {
      ok: true,
      absPath,
      name: basename(absPath),
      ext: extname(absPath).toLowerCase(),
      sizeBytes: st.size,
      fileKind: "binary",
    };
  }

  const preview = await previewWorkspaceOrLocalFile(absPath);
  return {
    ok: true,
    absPath,
    ...(focusLineRange ? { focusLineRange } : {}),
    ...preview,
  };
}
