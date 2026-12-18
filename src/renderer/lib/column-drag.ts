/**
 * 分栏拖拽的唯一实现：按下后跟踪鼠标水平位移，期间给 body 打 `data-col-resizing`
 * （样式据此禁用选择与过渡、画布据此暂停交互），松开时清理监听与标记。
 */
const RESIZING_ATTR = "data-col-resizing";

export function beginColumnDrag(
  e: { clientX: number; preventDefault(): void },
  onMove: (deltaX: number) => void,
  onEnd?: () => void,
): void {
  e.preventDefault();
  const startX = e.clientX;
  document.body.setAttribute(RESIZING_ATTR, "true");
  const move = (ev: MouseEvent) => onMove(ev.clientX - startX);
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    document.body.removeAttribute(RESIZING_ATTR);
    onEnd?.();
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
}

/** 当前是否处于分栏拖拽中。 */
export function isColumnDragActive(): boolean {
  return document.body.hasAttribute(RESIZING_ATTR);
}
