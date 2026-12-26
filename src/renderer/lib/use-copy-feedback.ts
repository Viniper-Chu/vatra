import { useCallback, useEffect, useRef, useState } from "react";

/** 统一复制反馈状态与定时器清理，防止卸载后 setState 泄漏。 */
export function useCopyFeedback(timeoutMs = 1500): {
  copied: boolean;
  copyText: (text: string) => Promise<void>;
} {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copyText = useCallback(
    async (text: string) => {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, timeoutMs);
    },
    [timeoutMs],
  );

  return { copied, copyText };
}
