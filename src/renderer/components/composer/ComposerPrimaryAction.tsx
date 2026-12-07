import React from "react";
import {
  formatVoiceElapsed,
  resolvePrimaryActionMode,
  type PrimaryActionMode,
} from "../../lib/voice-action";
import { CheckIcon, CloseIcon, MicIcon, SendArrowIcon, StopSquareIcon } from "../Icons";

export { resolvePrimaryActionMode, type PrimaryActionMode };

interface ComposerPrimaryActionProps {
  isRunning: boolean;
  hasText: boolean;
  hasAttachments: boolean;
  voiceSupported: boolean;
  voiceRecording: boolean;
  voiceBusy: boolean;
  voiceElapsedSec: number;
  onSend: () => void;
  onEnqueue: () => void;
  onSteer: () => void;
  onStop: () => void;
  onStartVoice: () => void;
  onStopVoice: () => void;
  onCancelVoice: () => void;
}

export const ComposerPrimaryAction: React.FC<ComposerPrimaryActionProps> = ({
  isRunning,
  hasText,
  hasAttachments,
  voiceSupported,
  voiceRecording,
  voiceBusy,
  voiceElapsedSec,
  onSend,
  onEnqueue,
  onSteer,
  onStop,
  onStartVoice,
  onStopVoice,
  onCancelVoice,
}) => {
  const mode = resolvePrimaryActionMode({
    isRunning,
    hasText,
    hasAttachments,
    voiceRecording,
    voiceBusy,
    voiceSupported,
  });

  if (mode === "voice_recording") {
    return (
      <div className="v-voice-action-cluster" data-recording="true">
        <div className="v-voice-rec-pill" role="status" aria-live="polite">
          <span className="v-voice-rec-dot" aria-hidden="true" />
          <span className="v-voice-rec-time v-tabular">{formatVoiceElapsed(voiceElapsedSec)}</span>
          <button
            type="button"
            className="v-ghost-btn v-voice-rec-cancel"
            data-tip="取消本次录音"
            data-kbd="Esc"
            aria-label="取消录音"
            onClick={onCancelVoice}
          >
            <CloseIcon size={11} />
          </button>
        </div>
        <button
          type="button"
          className="v-send-btn"
          data-mode="voice-confirm"
          data-tip="结束录音并转为文字"
          data-kbd="↵"
          aria-label="完成录音并转写"
          onClick={onStopVoice}
        >
          <CheckIcon size={15} />
        </button>
      </div>
    );
  }

  if (mode === "voice_busy") {
    return (
      <button
        type="button"
        className="v-send-btn"
        data-mode="voice-busy"
        disabled
        data-tip="正在离线识别语音…"
        aria-label="正在识别语音"
      >
        <span className="v-voice-spinner" aria-hidden="true" />
      </button>
    );
  }

  if (mode === "running") {
    return (
      <>
        {hasText ? (
          <>
            <button
              type="button"
              className="v-ghost-btn v-mode-pill"
              data-tip="待当前回答结束后自动发送"
              data-kbd="↵"
              onClick={onEnqueue}
            >
              排队 ↵
            </button>
            <button
              type="button"
              className="v-primary-btn v-mode-pill"
              data-tip="立即中断并转向此新指令"
              data-kbd="⌘↵"
              onClick={onSteer}
            >
              引导 ⌘↵
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="v-stop-btn"
          data-tip="停止当前生成"
          aria-label="停止生成"
          onClick={onStop}
        >
          <StopSquareIcon size={12} />
        </button>
      </>
    );
  }

  if (mode === "voice_idle") {
    return (
      <button
        type="button"
        className="v-send-btn"
        data-mode="voice-idle"
        data-tip="语音输入 (faster-whisper 离线识别)"
        aria-label="语音输入"
        onClick={onStartVoice}
      >
        <MicIcon size={15} />
      </button>
    );
  }

  return (
    <button
      type="button"
      className="v-send-btn"
      data-mode="send"
      disabled={!hasText && !hasAttachments}
      data-tip="发送消息"
      data-kbd="↵"
      aria-label="发送"
      onClick={onSend}
    >
      <SendArrowIcon size={16} />
    </button>
  );
};
