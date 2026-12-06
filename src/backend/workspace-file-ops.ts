import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { VatreRpcMap } from "../shared/protocol";
import { previewWorkspaceOrLocalFile } from "./attachment-parser";
import type { VatreDatabase } from "./db";
import {
  ensureDefaultAgentWorkspace,
  isCredentialSecretPath,
  isSensitivePath,
  resolveWorkspaceTarget,
  searchWorkspaceFiles,
} from "./workspace-tools";

export function handleWorkspaceSearchFiles(
  db: VatreDatabase,
  runningIds: ReadonlySet<string>,
  p: VatreRpcMap["workspace.searchFiles"]["params"],
): VatreRpcMap["workspace.searchFiles"]["result"] {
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

export async function handleWorkspaceFileAction(
  db: VatreDatabase,
  runningIds: ReadonlySet<string>,
  p: VatreRpcMap["workspace.fileAction"]["params"],
): Promise<VatreRpcMap["workspace.fileAction"]["result"]> {
  const summary = p.sessionId ? db.getSessionSummary(p.sessionId, runningIds) : undefined;
  const boundWorkspaceRoot =
    summary?.effectiveWorkspaceDir && existsSync(summary.effectiveWorkspaceDir)
      ? summary.effectiveWorkspaceDir
      : null;
  const workspaceRoot = boundWorkspaceRoot ?? (p.sessionId ? ensureDefaultAgentWorkspace(db.dataDir) : null);
  const rawInput = (p.filePath ?? "").trim().replace(/^@/u, "");
  if (!rawInput) {
    throw new Error("文件路径不能为空。");
  }

  let candidate = rawInput;
  if (candidate === "~") {
    candidate = homedir();
  } else if (candidate.startsWith("~/")) {
    candidate = join(homedir(), candidate.slice(2));
  } else if (rawInput.startsWith("file://")) {
    try {
      candidate = fileURLToPath(rawInput);
    } catch {
      throw new Error(`无效的文件链接：${rawInput}`);
    }
  }

  let absPath: string;
  if (isAbsolute(candidate)) {
    absPath = resolve(candidate);
    if (workspaceRoot && existsSync(workspaceRoot)) {
      const check = resolveWorkspaceTarget(workspaceRoot, absPath);
      if (check.insideWorkspace && isSensitivePath(check.relativePath, true)) {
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
    if (isSensitivePath(check.relativePath, true)) {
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
    spawn("/usr/bin/open", ["-R", absPath], { detached: true, stdio: "ignore" }).unref();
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
    spawn("/usr/bin/open", [absPath], { detached: true, stdio: "ignore" }).unref();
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
    ...preview,
  };
}
