import React, { useMemo } from "react";
import { buildUnifiedDiff, parseUnifiedDiffPatch, type UnifiedDiffLine } from "../../../shared/unified-diff";

export interface UnifiedDiffViewProps {
  diffPatch?: string;
  beforeText?: string;
  afterText?: string;
  filePath?: string;
  maxHeight?: number;
}

export const UnifiedDiffView: React.FC<UnifiedDiffViewProps> = ({
  diffPatch,
  beforeText,
  afterText,
  filePath,
  maxHeight = 280,
}) => {
  const lines: UnifiedDiffLine[] = useMemo(() => {
    if (diffPatch && diffPatch.trim()) {
      return parseUnifiedDiffPatch(diffPatch);
    }
    if (beforeText !== undefined || afterText !== undefined) {
      return buildUnifiedDiff(beforeText ?? "", afterText ?? "", 3).lines;
    }
    return [];
  }, [diffPatch, beforeText, afterText]);

  if (lines.length === 0) {
    return (
      <div className="v-udiff-empty">
        {filePath ? `${filePath} 无文本行级差异` : "无可显示的行级差异"}
      </div>
    );
  }

  return (
    <div
      className="v-udiff-wrap v-scroll"
      style={{ maxHeight }}
      role="region"
      aria-label={filePath ? `${filePath} 变更差异` : "代码变更差异"}
    >
      {lines.map((line, idx) => (
        <div key={idx} className="v-udiff-row" data-kind={line.type}>
          {line.type === "hunk" ? (
            <span className="v-udiff-hunk">{line.text}</span>
          ) : (
            <>
              <span className="v-udiff-ln v-tabular">{line.oldLine ?? ""}</span>
              <span className="v-udiff-ln v-tabular">{line.newLine ?? ""}</span>
              <span className="v-udiff-sign v-tabular">
                {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
              </span>
              <span className="v-udiff-code">{line.text || " "}</span>
            </>
          )}
        </div>
      ))}
    </div>
  );
};
