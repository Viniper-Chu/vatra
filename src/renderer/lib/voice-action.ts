export type PrimaryActionMode = "running" | "voice_recording" | "voice_busy" | "voice_idle" | "send";

export function formatVoiceElapsed(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function resolvePrimaryActionMode(opts: {
  isRunning: boolean;
  hasText: boolean;
  hasAttachments: boolean;
  voiceRecording: boolean;
  voiceBusy: boolean;
  voiceSupported: boolean;
}): PrimaryActionMode {
  if (opts.voiceRecording) return "voice_recording";
  if (opts.voiceBusy) return "voice_busy";
  if (opts.isRunning) return "running";
  if (!opts.hasText && !opts.hasAttachments && opts.voiceSupported) return "voice_idle";
  return "send";
}
