import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveBranchView } from "../shared/branch-tree";
import type { ChatStreamEvent, VatraRpcMap } from "../shared/protocol";
import type { VatraDatabase } from "./db";
import { executeOfficeDocumentTool } from "./office-doc-tools";
import { ensureDefaultAgentWorkspace } from "./workspace-tools";

export interface SessionExportContext {
  db: VatraDatabase;
  runs: {
    runningSessionIds(): ReadonlySet<string>;
    emit(event: ChatStreamEvent): void;
  };
}

function buildSessionMarkdownPayload(ctx: SessionExportContext, sessionId: string) {
  const runningIds = ctx.runs.runningSessionIds();
  const detail = ctx.db.getSessionDetail(sessionId, runningIds);
  if (!detail) throw new Error("会话不存在。");
  const branch = resolveBranchView(detail.allMessages, detail.summary.activeLeafId);
  const safeSlug =
    detail.summary.title
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48) || "session";
  const baseDir =
    detail.summary.effectiveWorkspaceDir && existsSync(detail.summary.effectiveWorkspaceDir)
      ? detail.summary.effectiveWorkspaceDir
      : ensureDefaultAgentWorkspace(ctx.db.dataDir);
  const exportDir = join(baseDir, "exports");
  mkdirSync(exportDir, { recursive: true });

  const bodySections: string[] = [];
  for (const msg of branch.visibleMessages) {
    bodySections.push(msg.role === "user" ? "## 提问" : "## Vatra 解答", "", msg.content.trim() || "（空内容）", "");
    if (msg.role === "assistant" && msg.toolCalls.length > 0) {
      bodySections.push("### 执行工具轨迹", "");
      for (const tc of msg.toolCalls) {
        bodySections.push(`- ${tc.title} (${tc.status})`);
      }
      bodySections.push("");
    }
  }

  const mdHeader: string[] = [
    `# ${detail.summary.title}`,
    "",
    `- 导出时间：${new Date().toLocaleString("zh-CN")}`,
    `- 模型：${detail.summary.modelId}`,
    ...(detail.summary.effectiveWorkspaceDir ? [`- 工作目录：${detail.summary.effectiveWorkspaceDir}`] : []),
    "",
  ];

  return {
    detail,
    baseDir,
    exportDir,
    safeSlug,
    markdown: [...mdHeader, ...bodySections].join("\n"),
    bodyMarkdown: bodySections.join("\n"),
  };
}

export function exportSessionMarkdown(
  ctx: SessionExportContext,
  sessionId: string,
): VatraRpcMap["sessions.exportMarkdown"]["result"] {
  const { detail, exportDir, safeSlug, markdown } = buildSessionMarkdownPayload(ctx, sessionId);
  const filePath = join(exportDir, `${safeSlug}-${Date.now()}.md`);
  writeFileSync(filePath, markdown, "utf8");
  const artifact = ctx.db.upsertArtifact({
    sessionId,
    messageId: null,
    kind: "markdown",
    title: `${detail.summary.title}（Markdown）`,
    content: markdown,
    meta: { filePath },
  });
  ctx.runs.emit({
    type: "artifact.upserted",
    sessionId,
    messageId: null,
    artifact,
  });
  return { ok: true, filePath, markdown, artifact };
}

export async function exportSessionPdf(
  ctx: SessionExportContext,
  sessionId: string,
): Promise<VatraRpcMap["sessions.exportPdf"]["result"]> {
  const { detail, baseDir, safeSlug, bodyMarkdown } = buildSessionMarkdownPayload(ctx, sessionId);
  const stamp = Date.now();
  const pdfRel = `exports/${safeSlug}-${stamp}.pdf`;
  const res = await executeOfficeDocumentTool({
    workspaceRoot: baseDir,
    args: {
      action: "create_pdf",
      outputPath: pdfRel,
      title: detail.summary.title,
      subtitle: `模型：${detail.summary.modelId} · 导出时间：${new Date().toLocaleString("zh-CN")}`,
      author: "Vatra Desktop",
      markdown: bodyMarkdown || "（当前会话暂无正文消息）",
      keepTex: true,
    },
  });
  if (!res.ok || !res.docBundle?.editions?.[0]?.pdfPath) {
    throw new Error(res.output || "会话 PDF 排版导出失败。");
  }
  const ed = res.docBundle.editions[0]!;
  const pdfPath = ed.pdfPath!;
  const texCandidate = pdfPath.replace(/\.pdf$/iu, ".tex");
  const texPath = existsSync(texCandidate) ? texCandidate : undefined;
  const artifact = ctx.db.upsertArtifact({
    sessionId,
    messageId: null,
    kind: "doc-bundle",
    title: `${basename(pdfPath)}`,
    content: res.output,
    meta: {
      filePath: pdfPath,
      docBundle: res.docBundle,
    },
  });
  ctx.runs.emit({
    type: "artifact.upserted",
    sessionId,
    messageId: null,
    artifact,
  });
  return {
    ok: true,
    pdfPath,
    ...(texPath ? { texPath } : {}),
    pageCount: ed.pageCount || 1,
    artifact,
  };
}
