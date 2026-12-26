import React, { useEffect, useState } from "react";
import type { ProjectSummary } from "../../shared/protocol";
import { CloseIcon, FolderIcon } from "./Icons";
import { ModalBackdrop } from "./ModalBackdrop";
import { errorMessage } from "../../shared/errors";

interface ProjectSettingsModalProps {
  project: ProjectSummary | null;
  onClose: () => void;
  onPickDirectory: () => Promise<string | null>;
  onSave: (
    projectId: string,
    patch: { name: string; folderPath: string | null; customInstructions: string },
  ) => Promise<void>;
}

export const ProjectSettingsModal: React.FC<ProjectSettingsModalProps> = ({
  project,
  onClose,
  onPickDirectory,
  onSave,
}) => {
  const [name, setName] = useState("");
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setFolderPath(project.folderPath);
    setInstructions(project.customInstructions ?? "");
    setErrorText(null);
  }, [project]);

  if (!project) return null;

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setErrorText("项目名称不能为空。");
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      await onSave(project.id, {
        name: trimmed,
        folderPath,
        customInstructions: instructions,
      });
      onClose();
    } catch (err) {
      setErrorText(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} ariaLabel="项目目录与专属规范">
      <div className="v-modal" style={{ maxWidth: 540 }} onClick={(e) => e.stopPropagation()}>
        <div className="v-modal-head">
          <span style={{ fontWeight: 600, fontSize: 15, letterSpacing: "-0.015em" }}>项目目录与专属规范</span>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            aria-label="关闭项目设置"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="v-modal-body v-scroll" style={{ gap: 16 }}>
          <div className="v-grouped-panel">
            <label className="v-grouped-row">
              <span className="v-grouped-label">项目名称</span>
              <input
                className="v-row-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="输入项目名称"
              />
            </label>

            <div className="v-grouped-row">
              <span className="v-grouped-label">绑定文件夹</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1, justifyContent: "flex-end" }}>
                <span
                  style={{
                    fontSize: 12,
                    color: folderPath ? "var(--text-primary)" : "var(--text-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    direction: "rtl",
                    textAlign: "left",
                  }}
                  title={folderPath ?? "未绑定目录"}
                >
                  {folderPath ?? "未绑定目录"}
                </span>
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{ padding: "3px 8px", fontSize: 12, flexShrink: 0, color: "var(--accent)" }}
                  onClick={() => {
                    void onPickDirectory().then((dir) => {
                      if (dir) setFolderPath(dir);
                    });
                  }}
                >
                  <FolderIcon size={12} />
                  <span>{folderPath ? "更换" : "选择目录"}</span>
                </button>
                {folderPath ? (
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "3px 7px", fontSize: 12, flexShrink: 0, color: "var(--danger)" }}
                    onClick={() => setFolderPath(null)}
                  >
                    解除
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 500 }}>项目专属指令与约定</span>
              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                工作区内 AGENT.md 与 .vatra/rules.md 也会自动生效
              </span>
            </div>
            <textarea
              rows={5}
              className="v-input v-scroll"
              style={{ resize: "vertical", lineHeight: 1.6, padding: "9px 11px" }}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="例如：所有数学推导保留精确分数与根式；每次编辑代码后优先运行 npm run typecheck。"
            />
          </div>

          {errorText ? (
            <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{errorText}</div>
          ) : null}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "6px 14px", fontSize: 13 }}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="v-primary-btn"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存项目设置"}
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
};
