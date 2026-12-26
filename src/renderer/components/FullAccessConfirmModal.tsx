import React from "react";
import { AlertTriangleIcon, CloseIcon } from "./Icons";
import { ModalBackdrop } from "./ModalBackdrop";

interface FullAccessConfirmModalProps {
  open: boolean;
  scopeLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export const FullAccessConfirmModal: React.FC<FullAccessConfirmModalProps> = ({
  open,
  scopeLabel,
  onCancel,
  onConfirm,
}) => {
  if (!open) return null;

  return (
    <ModalBackdrop onClose={onCancel} ariaLabel="开启完全访问确认">
      <div
        className="v-modal v-danger-modal"
        style={{ maxWidth: 440 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="v-modal-head v-danger-head">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--danger)", fontWeight: 600 }}>
            <AlertTriangleIcon size={16} />
            <span>开启完全访问确认</span>
          </span>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            aria-label="取消"
            onClick={onCancel}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="v-modal-body" style={{ gap: 14 }}>
          <div style={{ fontSize: 13.5, lineHeight: 1.65, color: "var(--text-primary)" }}>
            将<strong>{scopeLabel}</strong>切换为<strong style={{ color: "var(--danger)" }}>「完全访问」</strong>后，Agent
            在已绑定工作目录内写入文件、修改内容或运行终端命令将不再逐次弹窗征求同意。
          </div>

          <div className="v-grouped-panel" style={{ padding: "10px 14px", fontSize: 12.5, color: "var(--text-secondary)" }}>
            <div>1. 所有文件改动仍会自动生成检查点，可随时一键撤回还原。</div>
            <div style={{ marginTop: 4 }}>2. 建议结合顶栏「安全副本沙盒」隔离测试后再同步回原目录。</div>
            <div style={{ marginTop: 4 }}>3. 系统级越界破坏命令仍会被底层安全策略硬性拦截。</div>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "6px 14px", fontSize: 13 }}
              onClick={onCancel}
            >
              保持审慎
            </button>
            <button
              type="button"
              className="v-danger-btn"
              onClick={onConfirm}
            >
              确认开启完全访问
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
};
