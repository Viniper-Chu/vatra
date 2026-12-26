import React, { useEffect, useRef } from "react";

const openModalStack: symbol[] = [];

interface ModalBackdropProps {
  onClose: () => void;
  ariaLabel?: string;
  canClose?: boolean;
  children: React.ReactNode;
}

/**
 * 共享弹窗 Escape 栈 hook：仅栈顶响应 Escape；若栈顶不可关闭，仍阻止事件向底层穿透。
 */
export function useModalStackEscape(onClose: () => void, canClose = true, active = true): void {
  const tokenRef = useRef<symbol>(Symbol("vatra-modal"));
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const canCloseRef = useRef(canClose);
  canCloseRef.current = canClose;

  useEffect(() => {
    if (!active) return;
    const token = tokenRef.current;
    openModalStack.push(token);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (openModalStack[openModalStack.length - 1] !== token) return;
      e.preventDefault();
      e.stopPropagation();
      if (canCloseRef.current) onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      const idx = openModalStack.lastIndexOf(token);
      if (idx >= 0) openModalStack.splice(idx, 1);
    };
  }, [active]);
}

/**
 * 统一模态框遮罩与栈式 Escape 管理器：
 * 1) 仅栈顶模态框响应 Escape（嵌套弹窗不会双关）；
 * 2) 仅当按下与松开均发生在遮罩本身时才关闭（防止框选文字拖出误关）；
 * 3) 统一提供 role="dialog" 与 aria-modal="true"。
 */
export const ModalBackdrop: React.FC<ModalBackdropProps> = ({
  onClose,
  ariaLabel,
  canClose = true,
  children,
}) => {
  const pointerDownTargetRef = useRef<number | null>(null);
  useModalStackEscape(onClose, canClose, true);

  return (
    <div
      className="v-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onPointerDownCapture={(e) => {
        pointerDownTargetRef.current =
          e.button === 0 && e.target === e.currentTarget ? e.pointerId : null;
      }}
      onPointerCancel={() => {
        pointerDownTargetRef.current = null;
      }}
      onPointerUp={(e) => {
        const clickedOutside =
          pointerDownTargetRef.current === e.pointerId && e.target === e.currentTarget;
        pointerDownTargetRef.current = null;
        if (clickedOutside && canClose) onClose();
      }}
    >
      {children}
    </div>
  );
};
