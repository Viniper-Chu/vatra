import React, { useEffect, useRef, useState } from "react";
import {
  VATRA_APP_VERSION,
  type AppUpdateCheckResult,
  type AppUpdateInstallResult,
} from "../../shared/protocol";
import {
  ArrowUpCircleIcon,
  AsymmetricInfinityMark,
  CloseIcon,
  RefreshIcon,
  StepDoneCircleIcon,
  VatraMark,
} from "./Icons";

export const CodexUpdatePill: React.FC<{
  updateInfo: AppUpdateCheckResult | null;
  onOpenUpdateModal: () => void;
}> = ({ updateInfo, onOpenUpdateModal }) => {
  if (!updateInfo?.hasUpdate) return null;
  return (
    <button
      type="button"
      className="v-codex-update-pill"
      data-tip={`发现新版本 v${updateInfo.latestVersion}，点击查看更新`}
      onClick={onOpenUpdateModal}
    >
      <span className="v-codex-update-dot" aria-hidden="true" />
      <ArrowUpCircleIcon size={13} />
      <span className="v-tabular">更新就绪 v{updateInfo.latestVersion}</span>
    </button>
  );
};

type UpdatePhase = "idle" | "downloading" | "verifying" | "ready" | "error";

export const UpdateModalAndAnimation: React.FC<{
  open: boolean;
  updateInfo: AppUpdateCheckResult | null;
  checking: boolean;
  rehearsalMode?: boolean;
  onClose: () => void;
  onCheckAgain: () => Promise<void>;
  onPreviewAnimation: () => Promise<void>;
  onExecuteInstall: (opts: {
    downloadUrl: string;
    targetVersion: string;
    dryRun: boolean;
  }) => Promise<AppUpdateInstallResult>;
}> = ({
  open,
  updateInfo,
  checking,
  rehearsalMode = false,
  onClose,
  onCheckAgain,
  onPreviewAnimation,
  onExecuteInstall,
}) => {
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [progress, setProgress] = useState(0);
  const [installResult, setInstallResult] = useState<AppUpdateInstallResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      setPhase("idle");
      setProgress(0);
      setInstallResult(null);
      setErrorText(null);
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    }
  }, [open]);

  if (!open) return null;

  const hasUpdate = Boolean(updateInfo?.hasUpdate);
  const targetVersion = updateInfo?.latestVersion || "0.0.2";
  const isDryRun =
    rehearsalMode ||
    Boolean(updateInfo?.simulated) ||
    !updateInfo?.downloadUrl ||
    updateInfo.downloadUrl.startsWith("simulated://");

  const startUpdateFlow = async (forceDryRun: boolean) => {
    if (phase === "downloading" || phase === "verifying") return;
    setErrorText(null);
    setInstallResult(null);
    setPhase("downloading");
    setProgress(4);

    if (timerRef.current) window.clearInterval(timerRef.current);
    const startAt = performance.now();
    const downloadMs = 1150;

    await new Promise<void>((resolve) => {
      timerRef.current = window.setInterval(() => {
        const elapsed = performance.now() - startAt;
        const pct = Math.min(100, Math.round(4 + (elapsed / downloadMs) * 96));
        setProgress(pct);
        if (elapsed >= downloadMs) {
          if (timerRef.current) {
            window.clearInterval(timerRef.current);
            timerRef.current = null;
          }
          resolve();
        }
      }, 28);
    });

    setPhase("verifying");
    const minVerifyDelay = new Promise((r) => window.setTimeout(r, 950));
    try {
      const [res] = await Promise.all([
        onExecuteInstall({
          downloadUrl: updateInfo?.downloadUrl || `simulated://vatra-${targetVersion}-mac-arm64.zip`,
          targetVersion,
          dryRun: forceDryRun,
        }),
        minVerifyDelay,
      ]);
      setInstallResult(res);
      setPhase(res.ok ? "ready" : "error");
      if (!res.ok) setErrorText(res.message);
    } catch (err) {
      await minVerifyDelay;
      setPhase("error");
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const ringRadius = 32;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringOffset = ringCirc - (progress / 100) * ringCirc;

  return (
    <div
      className="v-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Vatra 软件更新"
      onClick={() => {
        if (phase !== "downloading" && phase !== "verifying") onClose();
      }}
    >
      <div className="v-modal v-update-modal" onClick={(e) => e.stopPropagation()}>
        <div className="v-modal-head">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <ArrowUpCircleIcon size={15} />
            <span style={{ fontWeight: 600, fontSize: 14.5 }}>软件更新</span>
          </div>
          {phase !== "downloading" && phase !== "verifying" ? (
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              aria-label="关闭更新窗口"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          ) : null}
        </div>

        {phase === "idle" || phase === "error" ? (
          <div className="v-update-body">
            <div className="v-update-hero">
              <div className="v-update-brand-core" data-updating="false">
                <VatraMark size={38} animated={hasUpdate} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 15.5, fontWeight: 600 }}>
                    {hasUpdate ? `Vatra v${targetVersion} 已就绪` : `Vatra 当前为 v${VATRA_APP_VERSION}`}
                  </span>
                  <span className="v-update-ver-pill v-tabular">
                    {hasUpdate ? `v${VATRA_APP_VERSION} -> v${targetVersion}` : `v${VATRA_APP_VERSION}`}
                  </span>
                </div>
                <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  {updateInfo?.statusText || "点击检查 GitHub Releases 最新版本"}
                </span>
              </div>
            </div>

            {updateInfo?.releaseNotes ? (
              <div className="v-update-notes v-scroll">{updateInfo.releaseNotes}</div>
            ) : null}

            {errorText ? (
              <div className="v-msg-error" style={{ margin: 0 }}>{errorText}</div>
            ) : null}

            <div className="v-update-foot">
              <button
                type="button"
                className="v-ghost-btn"
                disabled={checking}
                onClick={() => void onCheckAgain()}
              >
                <RefreshIcon size={13} />
                <span>{checking ? "正在检查…" : "重新检查"}</span>
              </button>

              <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                {!hasUpdate ? (
                  <button
                    type="button"
                    className="v-ghost-btn"
                    onClick={async () => {
                      await onPreviewAnimation();
                      void startUpdateFlow(true);
                    }}
                  >
                    <span>预览更新动画</span>
                  </button>
                ) : null}
                <button type="button" className="v-ghost-btn" onClick={onClose}>
                  稍后
                </button>
                {hasUpdate ? (
                  <button
                    type="button"
                    className="v-primary-btn"
                    onClick={() => void startUpdateFlow(isDryRun)}
                  >
                    {isDryRun ? "演示更新动画" : "立即更新"}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          <div className="v-update-overlay">
            <div className="v-update-stage-card" data-phase={phase}>
              {phase === "downloading" ? (
                <>
                  <div className="v-update-ring-wrap">
                    <svg className="v-update-ring" width="84" height="84" viewBox="0 0 84 84">
                      <circle
                        className="v-update-ring-track"
                        cx="42"
                        cy="42"
                        r={ringRadius}
                        strokeWidth="4.5"
                        fill="none"
                      />
                      <circle
                        className="v-update-ring-fill"
                        cx="42"
                        cy="42"
                        r={ringRadius}
                        strokeWidth="4.5"
                        fill="none"
                        strokeDasharray={ringCirc}
                        strokeDashoffset={ringOffset}
                      />
                    </svg>
                    <span className="v-update-ring-pct v-tabular">{progress}%</span>
                  </div>
                  <div className="v-update-stage-title">正在下载更新包 v{targetVersion}</div>
                  <div className="v-update-stage-sub">从 {updateInfo?.repo || "GitHub Releases"} 获取 Apple Silicon 签名归档</div>
                </>
              ) : phase === "verifying" ? (
                <>
                  <div className="v-update-brand-core" data-updating="true">
                    <VatraMark size={44} animated />
                  </div>
                  <div className="v-update-infinity-bar">
                    <AsymmetricInfinityMark size={20} active />
                  </div>
                  <div className="v-update-stage-title v-shimmer-text">正在校验签名与替换应用包</div>
                  <div className="v-update-stage-sub">正在核验 Apple Silicon Hardened Runtime 签名与束一致性</div>
                </>
              ) : (
                <>
                  <div className="v-update-done-badge">
                    <StepDoneCircleIcon size={40} />
                  </div>
                  <div className="v-update-stage-title">
                    {installResult?.dryRun ? "更新动画演练完成" : `已就绪 Vatra v${targetVersion}`}
                  </div>
                  <div className="v-update-stage-sub">
                    {installResult?.message || "更新已校验完成"}
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <button type="button" className="v-primary-btn" onClick={onClose}>
                      完成
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
