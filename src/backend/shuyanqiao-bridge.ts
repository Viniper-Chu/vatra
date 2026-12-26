import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { basename, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OcrRepairMeta, OcrRepairTargetWriteback, WorkspaceCheckpoint } from "../shared/protocol";
import { TurnCheckpointCollector } from "./checkpoint-store";
import type { VatraDatabase } from "./db";
import { normalizeMathTypography, type TypographyMode } from "./math-typography";
import { isLoopbackUrl } from "./net-policy";
import type { ToolSchemaDef } from "./providers/types";
import { isCredentialSecretPath, resolveWorkspaceTarget } from "./workspace-tools";
import { isInsideRealRoot } from "./real-path";
import { toolAction, toolPathArg } from "../shared/tool-taxonomy";

export const DEFAULT_SHUYANQIAO_ENDPOINT = "http://127.0.0.1:18765";

export const SHUYANQIAO_OCR_REPAIR_TOOL_DEF: ToolSchemaDef = {
  name: "shuyanqiao_ocr_repair",
  description:
    "vatra-shuyanqiao (18765) 数研桥本地数学 OCR 与题库公式修复工具：自动绕过系统代理直连 127.0.0.1:18765，提供 1) health 探测识别引擎状态；2) ocr_and_normalize 送检图片/PDF 并提取题面、原页裁图与 Obsidian 排版规整；3) repair_text 对题库错题或原文本进行对照修复并推送右侧对照工作台。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["health", "ocr_and_normalize", "repair_text"],
        description: "操作类型",
      },
      filePath: { type: "string", description: "ocr_and_normalize 的输入图片或 PDF 路径" },
      mode: {
        type: "string",
        enum: ["text", "formula", "table"],
        description: "OCR 识别或排版规整模式（默认 text）",
      },
      pages: { type: "string", description: "PDF 页码范围如 '1-3'" },
      rawText: { type: "string", description: "repair_text 待修复的原始文本" },
      cropImagePath: { type: "string", description: "repair_text 可选对照原图或裁图路径" },
      targetWriteback: {
        type: "object",
        description: "修复确认后的目标写回位置（file 或 sqlite）",
        properties: {
          kind: { type: "string", enum: ["file", "sqlite"] },
          path: { type: "string" },
          table: { type: "string" },
          rowId: { type: ["string", "number"] },
          idColumn: { type: "string" },
          column: { type: "string" },
        },
        required: ["kind", "path"],
      },
    },
    required: ["action"],
  },
};

interface ShuyanqiaoHealthResult {
  online: boolean;
  endpointUrl: string;
  model?: string;
  engineReady?: boolean;
  layoutReady?: boolean;
  busy?: boolean;
  typographyReviewed?: string;
  message: string;
}

/**
 * 直连环回 TCP 请求封装：严格绕过 HTTP_PROXY/HTTPS_PROXY（防止 127.0.0.1:7890 代理劫持），
 * 且不附加外部 Origin 请求头以免触发 18765 FastAPI TrustedHost / origin 403 拦截。
 */
async function directLoopbackRequest(params: {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; bodyText: string; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(params.url);
  } catch {
    return { ok: false, status: 0, bodyText: "", error: `无效的 18765 地址：${params.url}` };
  }
  if (!isLoopbackUrl(parsed.toString())) {
    return { ok: false, status: 0, bodyText: "", error: `出于本地环回安全策略，禁止直连非本机地址：${parsed.hostname}` };
  }

  return new Promise((resolveReq) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 18765,
        path: `${parsed.pathname}${parsed.search}`,
        method: params.method,
        headers: {
          ...(params.headers ?? {}),
          ...(params.body ? { "Content-Length": String(params.body.byteLength) } : {}),
        },
        // 明确指定无代理直连 agent，绝不继承环境变量或 Chromium 系统代理
        agent: new http.Agent({ keepAlive: false }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode ?? 0;
          resolveReq({ ok: code >= 200 && code < 300, status: code, bodyText });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("请求 18765 本地服务超时"));
    }, params.timeoutMs ?? 8000);

    const onAbort = () => req.destroy(new Error("请求已中断"));
    params.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      resolveReq({ ok: false, status: 0, bodyText: "", error: err.message });
    });

    req.on("close", () => {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
    });

    if (params.body) req.write(params.body);
    req.end();
  });
}

export async function probeShuyanqiaoHealth(
  endpointUrl = DEFAULT_SHUYANQIAO_ENDPOINT,
  signal?: AbortSignal,
): Promise<ShuyanqiaoHealthResult> {
  const base = endpointUrl.replace(/\/+$/u, "");
  const res = await directLoopbackRequest({
    url: `${base}/api/health`,
    method: "GET",
    timeoutMs: 3000,
    signal,
  });
  if (!res.ok) {
    return {
      online: false,
      endpointUrl: base,
      message: `18765 本地 OCR 当前未运行或不可达（已绕过代理直连；离线排版规整与写回仍可用）`,
    };
  }
  try {
    const json = JSON.parse(res.bodyText) as Record<string, unknown>;
    const model = typeof json.model === "string" ? json.model : "PaddleOCR-VL";
    const engineReady = Boolean(json.engine_ready ?? true);
    const layoutReady = Boolean(json.layout_ready);
    const busy = Boolean(json.busy);
    const typographyReviewed =
      typeof json.typography_rules_reviewed === "string" ? json.typography_rules_reviewed : undefined;
    return {
      online: true,
      endpointUrl: base,
      model,
      engineReady,
      layoutReady,
      busy,
      typographyReviewed,
      message: `18765 直连在线（${model}${busy ? " / 正在识别" : engineReady ? " / 推理就绪" : " / 待唤醒"}）`,
    };
  } catch {
    return {
      online: false,
      endpointUrl: base,
      message: "18765 返回了非 JSON 健康检查响应",
    };
  }
}

export async function normalizeWithShuyanqiao(params: {
  text: string;
  mode?: TypographyMode;
  endpointUrl?: string;
  signal?: AbortSignal;
}): Promise<{
  text: string;
  changed: boolean;
  counts: Record<string, number>;
  warnings: string[];
  source: "shuyanqiao" | "builtin";
}> {
  const base = (params.endpointUrl || DEFAULT_SHUYANQIAO_ENDPOINT).replace(/\/+$/u, "");
  const mode = params.mode ?? "text";
  const body = Buffer.from(JSON.stringify({ text: params.text, mode }), "utf8");
  const res = await directLoopbackRequest({
    url: `${base}/api/normalize`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    timeoutMs: 5000,
    signal: params.signal,
  });

  if (res.ok) {
    try {
      const data = JSON.parse(res.bodyText) as {
        text?: string;
        changed?: boolean;
        counts?: Record<string, number>;
        warnings?: string[];
      };
      if (typeof data.text === "string") {
        // 用 Vatra 最新规则再核查一遍兜底
        const merged = normalizeMathTypography(data.text, mode);
        return {
          text: merged.text,
          changed: merged.text !== params.text,
          counts: { ...(data.counts ?? {}), ...merged.counts },
          warnings: [...new Set([...(data.warnings ?? []), ...merged.warnings])],
          source: "shuyanqiao",
        };
      }
    } catch {
      // fall through to builtin normalizer
    }
  }

  const localRes = normalizeMathTypography(params.text, mode);
  return {
    ...localRes,
    source: "builtin",
  };
}

function fileToDataUrl(absPath: string): string | undefined {
  if (!existsSync(absPath)) return undefined;
  const lower = absPath.toLowerCase();
  const mime =
    lower.endsWith(".jpg") || lower.endsWith(".jpeg")
      ? "image/jpeg"
      : lower.endsWith(".webp")
        ? "image/webp"
        : "image/png";
  try {
    const buf = readFileSync(absPath);
    if (buf.byteLength > 8 * 1024 * 1024) return undefined;
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

function buildMultipartBody(params: {
  fileName: string;
  fileBytes: Buffer;
  mode: string;
  pages: string;
}): { body: Buffer; contentType: string } {
  const boundary = `----VatraOcrBoundary${Date.now().toString(16)}`;
  const chunks: Buffer[] = [];
  const pushText = (s: string) => chunks.push(Buffer.from(s, "utf8"));

  pushText(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.fileName.replace(/"/gu, "")}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  chunks.push(params.fileBytes);
  pushText(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="mode"\r\n\r\n${params.mode}\r\n`);
  pushText(`--${boundary}\r\nContent-Disposition: form-data; name="pages"\r\n\r\n${params.pages}\r\n`);
  pushText(`--${boundary}--\r\n`);

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export async function executeShuyanqiaoOcrRepair(params: {
  workspaceRoot: string;
  endpointUrl?: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; output: string; ocrRepair?: OcrRepairMeta; artifactTitle?: string }> {
  const base = String(params.endpointUrl || DEFAULT_SHUYANQIAO_ENDPOINT).replace(/\/+$/u, "");
  const action = toolAction("shuyanqiao_ocr_repair", params.args);

  if (action === "health") {
    const h = await probeShuyanqiaoHealth(base, params.signal);
    return {
      ok: true,
      output: JSON.stringify(h, null, 2),
    };
  }

  if (action === "ocr_and_normalize") {
    const fp = toolPathArg(params.args.filePath);
    if (!fp) return { ok: false, output: "ocr_and_normalize 需要提供 filePath。" };
    const absFile = resolve(params.workspaceRoot, fp);
    if (!existsSync(absFile)) return { ok: false, output: `输入文件不存在：${absFile}` };

    const health = await probeShuyanqiaoHealth(base, params.signal);
    if (!health.online) {
      return {
        ok: false,
        output: `无法送检识别：${health.message}。请先启动「本地数学 OCR.app」（18765），或改用 repair_text 传入原题文本做离线排版修复。`,
      };
    }

    const mode = (String(params.args.mode ?? "text") as TypographyMode) || "text";
    const pages = String(params.args.pages ?? "");
    const rawBytes = readFileSync(absFile);
    const mp = buildMultipartBody({
      fileName: basename(absFile),
      fileBytes: rawBytes,
      mode,
      pages,
    });

    const ocrRes = await directLoopbackRequest({
      url: `${base}/api/ocr`,
      method: "POST",
      headers: { "Content-Type": mp.contentType },
      body: mp.body,
      timeoutMs: 120000,
      signal: params.signal,
    });
    if (!ocrRes.ok) {
      return {
        ok: false,
        output: `18765 OCR 请求失败（HTTP ${ocrRes.status}）：${ocrRes.error || ocrRes.bodyText.slice(0, 240)}`,
      };
    }

    const parsed = JSON.parse(ocrRes.bodyText) as {
      text?: string;
      warnings?: string[];
      model?: string;
      images?: Record<string, { data_base64?: string }>;
    };
    const rawText = String(parsed.text ?? "");
    const assetDir = resolve(params.workspaceRoot, "ocr-assets");
    mkdirSync(assetDir, { recursive: true });

    let primaryCropPath: string | undefined;
    let primaryCropDataUrl: string | undefined;
    for (const [imgKey, imgObj] of Object.entries(parsed.images ?? {})) {
      if (!imgObj?.data_base64) continue;
      const outImg = resolve(assetDir, basename(imgKey));
      // 按真实路径判定：工作区内的符号链接不得把识别图片写到工作区外
      if (!isInsideRealRoot(params.workspaceRoot, relative(params.workspaceRoot, outImg))) continue;
      writeFileSync(outImg, Buffer.from(imgObj.data_base64, "base64"));
      if (!primaryCropPath) {
        primaryCropPath = outImg;
        primaryCropDataUrl = `data:image/png;base64,${imgObj.data_base64}`;
      }
    }
    if (!primaryCropDataUrl && /\.(png|jpe?g|webp)$/iu.test(absFile)) {
      primaryCropPath = absFile;
      primaryCropDataUrl = fileToDataUrl(absFile);
    }

    const norm = await normalizeWithShuyanqiao({
      text: rawText,
      mode,
      endpointUrl: base,
      signal: params.signal,
    });

    const targetWriteback =
      params.args.targetWriteback && typeof params.args.targetWriteback === "object"
        ? (params.args.targetWriteback as OcrRepairTargetWriteback)
        : undefined;

    const ocrRepair: OcrRepairMeta = {
      sourcePath: absFile,
      ...(primaryCropPath ? { cropImagePath: primaryCropPath } : {}),
      ...(primaryCropDataUrl ? { cropImageDataUrl: primaryCropDataUrl } : {}),
      rawText,
      repairedText: norm.text,
      ruleCounts: norm.counts,
      warnings: [...(parsed.warnings ?? []), ...norm.warnings],
      serviceOnline: true,
      serviceModel: parsed.model || health.model,
      ...(targetWriteback ? { targetWriteback } : {}),
    };

    return {
      ok: true,
      ocrRepair,
      artifactTitle: `数研桥对照修复 (${basename(absFile)})`,
      output: [
        `已完成 18765 识别与数学排版规整（模型：${ocrRepair.serviceModel}，引擎来源：${norm.source}）：`,
        ...(primaryCropPath ? [`- 提取原页裁图：![裁图预览](${primaryCropPath})`] : []),
        `- 规则命中项：${Object.entries(norm.counts).map(([k, v]) => `${k}=${v}`).join("、") || "无改动"}`,
        ...(ocrRepair.warnings.length ? [`- 审校提示：${ocrRepair.warnings.join("；")}`] : []),
        "",
        "已将「原页裁图 vs 原始 OCR vs 修复正文」推送到右侧辅助工作台，可直接精修并一键写回。",
      ].join("\n"),
    };
  }

  if (action === "repair_text") {
    const rawText = String(params.args.rawText ?? "");
    if (!rawText.trim()) return { ok: false, output: "repair_text 需要提供 rawText。" };
    const mode = (String(params.args.mode ?? "text") as TypographyMode) || "text";
    const health = await probeShuyanqiaoHealth(base, params.signal);
    const norm = await normalizeWithShuyanqiao({
      text: rawText,
      mode,
      endpointUrl: base,
      signal: params.signal,
    });

    let cropPath: string | undefined;
    let cropDataUrl: string | undefined;
    if (typeof params.args.cropImagePath === "string" && params.args.cropImagePath.trim()) {
      const absCrop = resolve(params.workspaceRoot, params.args.cropImagePath.trim());
      if (existsSync(absCrop)) {
        cropPath = absCrop;
        cropDataUrl = fileToDataUrl(absCrop);
      }
    }

    const targetWriteback =
      params.args.targetWriteback && typeof params.args.targetWriteback === "object"
        ? (params.args.targetWriteback as OcrRepairTargetWriteback)
        : undefined;

    const ocrRepair: OcrRepairMeta = {
      ...(cropPath ? { cropImagePath: cropPath } : {}),
      ...(cropDataUrl ? { cropImageDataUrl: cropDataUrl } : {}),
      rawText,
      repairedText: norm.text,
      ruleCounts: norm.counts,
      warnings: norm.warnings,
      serviceOnline: health.online,
      serviceModel: health.model,
      ...(targetWriteback ? { targetWriteback } : {}),
    };

    return {
      ok: true,
      ocrRepair,
      artifactTitle: "公式排版对照修复",
      output: [
        `已完成题面与公式对照规整（引擎来源：${norm.source === "shuyanqiao" ? "18765 /api/normalize" : "Vatra 内置规则引擎"}）：`,
        `- 规则命中：${Object.entries(norm.counts).map(([k, v]) => `${k}=${v}`).join("、") || "已符合规范"}`,
        ...(norm.warnings.length ? [`- 提示：${norm.warnings.join("；")}`] : []),
        "",
        norm.text,
      ].join("\n"),
    };
  }

  return { ok: false, output: `不支持的 shuyanqiao_ocr_repair action: ${action}` };
}

function assertSafeIdentifier(id: string, label: string): string {
  const clean = id.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(clean)) {
    throw new Error(`非法的 SQLite ${label} 标识符：${id}`);
  }
  return `"${clean}"`;
}

export async function applyShuyanqiaoRepair(params: {
  db: VatraDatabase;
  sessionId: string;
  artifactId: string;
  repairedText: string;
  targetWriteback?: OcrRepairTargetWriteback;
}): Promise<{
  ok: boolean;
  artifact: ReturnType<VatraDatabase["listArtifacts"]>[number];
  artifacts: ReturnType<VatraDatabase["listArtifacts"]>;
  writtenTarget?: string;
  checkpoint?: WorkspaceCheckpoint;
}> {
  const detail = params.db.getSessionDetail(params.sessionId, new Set());
  if (!detail) throw new Error("会话不存在。");
  const existing = detail.artifacts.find((a) => a.id === params.artifactId);
  if (!existing) throw new Error("工作台修复产物不存在。");

  const nextWriteback = params.targetWriteback ?? existing.meta.ocrRepair?.targetWriteback;
  const workspaceRoot = detail.summary.effectiveWorkspaceDir ?? null;
  let writtenTarget: string | undefined;
  let checkpoint: WorkspaceCheckpoint | undefined;

  if (nextWriteback) {
    if (nextWriteback.kind === "file") {
      if (!workspaceRoot || !existsSync(workspaceRoot)) {
        throw new Error("当前会话未绑定有效工作区，写回本地文件前请先绑定目录。");
      }
      const target = resolveWorkspaceTarget(workspaceRoot, nextWriteback.path);
      if (!target.insideWorkspace) {
        throw new Error(`安全拒绝：写回文件越界出工作区 (${nextWriteback.path})。`);
      }
      if (isCredentialSecretPath(target.relativePath) || isCredentialSecretPath(target.absPath)) {
        throw new Error(`安全拒绝：禁止写回凭据或敏感路径 (${target.relativePath})。`);
      }
      const collector = new TurnCheckpointCollector(
        params.db,
        params.sessionId,
        existing.messageId,
        workspaceRoot,
        "OCR 修复写回",
      );
      collector.captureBefore(target.absPath, target.relativePath);
      writeFileSync(target.absPath, params.repairedText, "utf8");
      const rec = collector.recordAfter(target.absPath, target.relativePath, false);
      checkpoint = rec.checkpoint;
      writtenTarget = target.absPath;
    } else if (nextWriteback.kind === "sqlite") {
      const dbFileRaw = workspaceRoot
        ? resolve(workspaceRoot, nextWriteback.path)
        : resolve(nextWriteback.path);
      if (!existsSync(dbFileRaw)) {
        throw new Error(`目标 SQLite 题库不存在：${dbFileRaw}`);
      }
      const dbFile = realpathSync(dbFileRaw);
      const mainDbReal = existsSync(params.db.dbPath) ? realpathSync(params.db.dbPath) : resolve(params.db.dbPath);
      if (dbFile.toLowerCase() === mainDbReal.toLowerCase()) {
        throw new Error("禁止通过修复接口直接覆写 Vatra 主数据库。");
      }
      const allowedRoots = [
        ...(workspaceRoot && existsSync(workspaceRoot) ? [workspaceRoot] : []),
        ...params.db.getSettings().questionBankDirs.filter((d) => existsSync(d)),
      ];
      if (!allowedRoots.some((root) => isInsideRealRoot(root, dbFile))) {
        throw new Error("安全拒绝：目标 SQLite 题库必须位于当前工作区或设置中的题库目录内。");
      }
      const backupDir = join(params.db.dataDir, "backups");
      mkdirSync(backupDir, { recursive: true });
      copyFileSync(dbFile, join(backupDir, `${Date.now()}-${basename(dbFile)}`));

      const tbl = assertSafeIdentifier(nextWriteback.table || "questions", "表名");
      const col = assertSafeIdentifier(nextWriteback.column || "stem", "列名");
      const idCol = assertSafeIdentifier(nextWriteback.idColumn || "id", "主键列名");
      if (nextWriteback.rowId === undefined || nextWriteback.rowId === null) {
        throw new Error("SQLite 写回必须提供明确的 rowId。");
      }

      const extDb = new DatabaseSync(dbFile);
      try {
        const res = extDb
          .prepare(`UPDATE ${tbl} SET ${col} = ? WHERE ${idCol} = ?`)
          .run(params.repairedText, nextWriteback.rowId);
        if (Number(res.changes ?? 0) === 0) {
          throw new Error(`目标数据库未匹配到行 (${idCol} = ${String(nextWriteback.rowId)})`);
        }
      } finally {
        extDb.close();
      }
      writtenTarget = `${dbFile}#${nextWriteback.table || "questions"}:${String(nextWriteback.rowId)}`;
    }
  }

  const prevMeta = existing.meta.ocrRepair ?? {
    rawText: existing.content,
    repairedText: params.repairedText,
    ruleCounts: {},
    warnings: [],
    serviceOnline: false,
  };

  const saved = params.db.upsertArtifact({
    sessionId: params.sessionId,
    id: existing.id,
    messageId: existing.messageId,
    kind: "ocr-repair",
    title: existing.title,
    content: params.repairedText,
    meta: {
      ...existing.meta,
      ocrRepair: {
        ...prevMeta,
        repairedText: params.repairedText,
        ...(nextWriteback ? { targetWriteback: nextWriteback } : {}),
      },
    },
  });

  return {
    ok: true,
    artifact: saved,
    artifacts: params.db.listArtifacts(params.sessionId),
    ...(writtenTarget ? { writtenTarget } : {}),
    ...(checkpoint ? { checkpoint } : {}),
  };
}
