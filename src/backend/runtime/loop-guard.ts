import { repairAndParseToolArgs } from "../../shared/path-utils";

import { FILE_MUTATE_TOOLS } from "../../shared/tool-taxonomy";
function canonicalizeValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeValue);
  }
  if (val && typeof val === "object") {
    const rec = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      sorted[k] = canonicalizeValue(rec[k]);
    }
    return sorted;
  }
  return val;
}

function signatureForCall(name: string, rawArgsJson: string): string {
  const parsed = repairAndParseToolArgs(rawArgsJson);
  if (!parsed.ok) {
    return `${name}:__raw__:${rawArgsJson.trim()}`;
  }
  return `${name}:${JSON.stringify(canonicalizeValue(parsed.value))}`;
}

export class ToolLoopGuard {
  private readonly exactCounts = new Map<string, number>();
  private readonly exactErrorCounts = new Map<string, number>();
  private readonly consecutiveToolErrors = new Map<string, number>();

  checkBeforeCall(name: string, rawArgsJson: string): { blocked: boolean; reason?: string } {
    const sig = signatureForCall(name, rawArgsJson);
    const totalCount = this.exactCounts.get(sig) ?? 0;
    const errCount = this.exactErrorCounts.get(sig) ?? 0;

    if (totalCount >= 3 || errCount >= 2) {
      return {
        blocked: true,
        reason: `[防死循环拦截] 工具「${name}」已使用完全相同的参数连续调用 ${totalCount} 次（其中失败 ${errCount} 次），已阻止原样重放。请立即更换工具或调整参数（如用 code_intelligence(outline/batch_search) 查清行号与符号，或切换思路完成当前阶段）。`,
      };
    }
    return { blocked: false };
  }

  recordAfterCall(name: string, rawArgsJson: string, isError: boolean, output: string): string {
    const parsed = repairAndParseToolArgs(rawArgsJson);
    const args = parsed.ok ? parsed.value : {};
    const action = typeof args.action === "string" ? args.action : "";
    const sig = signatureForCall(name, rawArgsJson);

    if (!isError) {
      const mutatesFiles =
        FILE_MUTATE_TOOLS.has(name) ||
        (name === "code_intelligence" && action === "multi_edit");
      if (mutatesFiles) {
        this.exactCounts.clear();
        this.consecutiveToolErrors.clear();
        return output;
      }
      const mutatesExternalState =
        name === "run_command" ||
        name === "job_start" ||
        name === "math_generate_plot" ||
        (name === "math_doc_manage" && action !== "lint_typography") ||
        (name === "office_document_tool" && action.startsWith("create_"));
      if (mutatesExternalState) {
        for (const k of this.exactCounts.keys()) {
          if (k !== sig) {
            this.exactCounts.delete(k);
          }
        }
        this.consecutiveToolErrors.clear();
      }
      const mutatesBrowser =
        name === "browser_automate" &&
        ["navigate", "click", "fill", "press", "select", "scroll", "evaluate"].includes(action);
      if (mutatesBrowser) {
        for (const k of this.exactCounts.keys()) {
          if (k.startsWith("browser_automate:")) {
            this.exactCounts.delete(k);
          }
        }
      }
    }

    const nextTotal = (this.exactCounts.get(sig) ?? 0) + 1;
    this.exactCounts.set(sig, nextTotal);

    if (isError) {
      this.exactErrorCounts.set(sig, (this.exactErrorCounts.get(sig) ?? 0) + 1);
      this.consecutiveToolErrors.set(name, (this.consecutiveToolErrors.get(name) ?? 0) + 1);
    } else {
      this.exactErrorCounts.set(sig, 0);
      this.consecutiveToolErrors.set(name, 0);
    }

    const consecErr = this.consecutiveToolErrors.get(name) ?? 0;
    if (nextTotal === 2 || consecErr >= 2) {
      return `${output}\n\n[自愈提示：已连续重复或失败（${name} 相同参数第 ${nextTotal} 次 / 连续错误 ${consecErr} 次），请勿原样重试——可改用 code_intelligence(outline/batch_search) 核实行号上下文，或调整参数路径后继续]`;
    }
    return output;
  }
}
