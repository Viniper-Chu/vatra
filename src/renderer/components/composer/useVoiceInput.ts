import { useEffect, useRef, useState } from "react";
import type { VoiceTranscribeResult } from "../../../shared/protocol";
import { startWavRecording, type WavRecorderSession } from "../../lib/wav-recorder";

export function useVoiceInput(opts: {
  draftText: string;
  onDraftChange: (next: string) => void;
  onVoiceTranscribe?: (wavBase64: string) => Promise<VoiceTranscribeResult>;
  focusInput: () => void;
}) {
  const { draftText, onDraftChange, onVoiceTranscribe, focusInput } = opts;
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceElapsedSec, setVoiceElapsedSec] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recorderRef = useRef<WavRecorderSession | null>(null);
  const timerRef = useRef<number | null>(null);

  const stopTimer = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      stopTimer();
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const cancelVoice = () => {
    stopTimer();
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setVoiceRecording(false);
    setVoiceElapsedSec(0);
  };

  const startVoice = async () => {
    if (voiceBusy || voiceRecording || !onVoiceTranscribe) return;
    setVoiceError(null);
    try {
      const session = await startWavRecording();
      recorderRef.current = session;
      setVoiceElapsedSec(0);
      setVoiceRecording(true);
      stopTimer();
      timerRef.current = window.setInterval(() => {
        setVoiceElapsedSec((sec) => sec + 1);
      }, 1000);
    } catch (err) {
      setVoiceError(err instanceof Error ? err.message : String(err));
    }
  };

  const stopAndTranscribeVoice = async () => {
    if (voiceBusy || !voiceRecording || !onVoiceTranscribe) return;
    stopTimer();
    setVoiceRecording(false);
    setVoiceElapsedSec(0);
    setVoiceBusy(true);
    try {
      const wavBase64 = await (recorderRef.current ? recorderRef.current.stop() : Promise.resolve(""));
      recorderRef.current = null;
      if (!wavBase64) return;
      const res = await onVoiceTranscribe(wavBase64);
      if (res.ok && res.transcript.trim()) {
        const prefix = draftText.trimEnd();
        onDraftChange(prefix ? `${prefix} ${res.transcript.trim()}` : res.transcript.trim());
        window.requestAnimationFrame(() => focusInput());
      } else if (!res.ok) {
        setVoiceError(res.error || "离线语音识别未成功，请确认本机语音模型可用。");
      }
    } catch (err) {
      recorderRef.current = null;
      setVoiceError(err instanceof Error ? err.message : String(err));
    } finally {
      setVoiceBusy(false);
    }
  };

  const toggleVoice = async () => {
    if (voiceRecording) {
      await stopAndTranscribeVoice();
    } else {
      await startVoice();
    }
  };

  return {
    voiceSupported: Boolean(onVoiceTranscribe),
    voiceRecording,
    voiceBusy,
    voiceElapsedSec,
    voiceError,
    setVoiceError,
    startVoice,
    stopAndTranscribeVoice,
    cancelVoice,
    toggleVoice,
  };
}
