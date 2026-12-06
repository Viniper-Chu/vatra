import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon, ChevronRightIcon } from "./Icons";

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  submenu?: ContextMenuItem[];
  onSelect?: () => void | Promise<void>;
}

interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

type ContextMenuListener = (state: ContextMenuState | null) => void;

const listeners = new Set<ContextMenuListener>();

export function openContextMenu(clientX: number, clientY: number, items: ContextMenuItem[]): void {
  const cleaned: ContextMenuItem[] = [];
  for (const item of items) {
    if (item.separator) {
      if (cleaned.length > 0 && !cleaned[cleaned.length - 1]?.separator) {
        cleaned.push(item);
      }
    } else {
      cleaned.push(item);
    }
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1]?.separator) {
    cleaned.pop();
  }
  if (cleaned.length === 0) return;

  const nextState: ContextMenuState = { x: clientX, y: clientY, items: cleaned };
  for (const fn of listeners) fn(nextState);
}

export function closeContextMenu(): void {
  for (const fn of listeners) fn(null);
}

interface MenuSurfaceProps {
  items: ContextMenuItem[];
  anchorX: number;
  anchorY: number;
  isSubmenu?: boolean;
  parentRect?: DOMRect | null;
  onCloseAll: () => void;
}

const ContextMenuSurface: React.FC<MenuSurfaceProps> = ({
  items,
  anchorX,
  anchorY,
  isSubmenu = false,
  parentRect = null,
  onCloseAll,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: anchorX, top: anchorY });
  const [focusedIdx, setFocusedIdx] = useState<number>(-1);
  const [openSubIndex, setOpenSubIndex] = useState<number | null>(null);
  const [subRect, setSubRect] = useState<DOMRect | null>(null);

  const actionableIndices = items
    .map((item, idx) => (!item.separator && !item.disabled ? idx : -1))
    .filter((idx) => idx >= 0);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorX;
    let top = anchorY;

    if (isSubmenu && parentRect) {
      left = parentRect.right + 4;
      top = parentRect.top - 4;
      if (left + rect.width + pad > vw) {
        left = Math.max(pad, parentRect.left - rect.width - 4);
      }
    } else {
      if (left + rect.width + pad > vw) {
        left = Math.max(pad, vw - rect.width - pad);
      }
    }

    if (top + rect.height + pad > vh) {
      top = Math.max(pad, vh - rect.height - pad);
    }
    if (left < pad) left = pad;
    if (top < pad) top = pad;

    setPos({ left, top });
  }, [anchorX, anchorY, isSubmenu, parentRect, items]);

  useEffect(() => {
    if (isSubmenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseAll();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (actionableIndices.length === 0) return;
        const curPos = actionableIndices.indexOf(focusedIdx);
        const nextIdx = actionableIndices[(curPos + 1) % actionableIndices.length]!;
        setFocusedIdx(nextIdx);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (actionableIndices.length === 0) return;
        const curPos = actionableIndices.indexOf(focusedIdx);
        const nextIdx =
          curPos <= 0
            ? actionableIndices[actionableIndices.length - 1]!
            : actionableIndices[curPos - 1]!;
        setFocusedIdx(nextIdx);
        return;
      }
      if (e.key === "ArrowRight" && focusedIdx >= 0) {
        const target = items[focusedIdx];
        if (target?.submenu?.length) {
          e.preventDefault();
          const btnEl = menuRef.current?.querySelector<HTMLElement>(`[data-ctx-idx="${focusedIdx}"]`);
          setOpenSubIndex(focusedIdx);
          setSubRect(btnEl?.getBoundingClientRect() ?? null);
        }
        return;
      }
      if (e.key === "ArrowLeft" && openSubIndex !== null) {
        e.preventDefault();
        setOpenSubIndex(null);
        return;
      }
      if (e.key === "Enter" && focusedIdx >= 0) {
        const target = items[focusedIdx];
        if (!target || target.disabled || target.separator) return;
        e.preventDefault();
        if (target.submenu?.length) {
          const btnEl = menuRef.current?.querySelector<HTMLElement>(`[data-ctx-idx="${focusedIdx}"]`);
          setOpenSubIndex(focusedIdx);
          setSubRect(btnEl?.getBoundingClientRect() ?? null);
          return;
        }
        onCloseAll();
        if (target.onSelect) {
          void Promise.resolve(target.onSelect());
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [actionableIndices, focusedIdx, isSubmenu, items, onCloseAll, openSubIndex]);

  return (
    <>
      <div
        ref={menuRef}
        role="menu"
        className={isSubmenu ? "v-context-menu v-context-menu-sub" : "v-context-menu"}
        style={{ left: pos.left, top: pos.top }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {items.map((item, idx) => {
          if (item.separator) {
            return <div key={item.id} role="separator" className="v-context-sep" />;
          }
          const hasSub = Boolean(item.submenu && item.submenu.length > 0);
          const isActiveFocus = focusedIdx === idx || openSubIndex === idx;
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              data-ctx-idx={idx}
              data-danger={item.danger ? "true" : undefined}
              data-focused={isActiveFocus ? "true" : undefined}
              disabled={item.disabled}
              className="v-context-item"
              onMouseEnter={(e) => {
                setFocusedIdx(idx);
                if (hasSub && !item.disabled) {
                  setOpenSubIndex(idx);
                  setSubRect(e.currentTarget.getBoundingClientRect());
                } else {
                  setOpenSubIndex(null);
                }
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (item.disabled) return;
                if (hasSub) {
                  setOpenSubIndex(openSubIndex === idx ? null : idx);
                  setSubRect(e.currentTarget.getBoundingClientRect());
                  return;
                }
                onCloseAll();
                if (item.onSelect) {
                  void Promise.resolve(item.onSelect());
                }
              }}
            >
              <span className="v-context-item-lead">
                {item.checked !== undefined ? (
                  <span className="v-context-icon">{item.checked ? <CheckIcon size={13} /> : null}</span>
                ) : item.icon ? (
                  <span className="v-context-icon">{item.icon}</span>
                ) : null}
                <span className="v-context-label">{item.label}</span>
              </span>

              <span className="v-context-item-trail">
                {item.shortcut ? <kbd className="v-context-kbd">{item.shortcut}</kbd> : null}
                {hasSub ? <ChevronRightIcon size={12} /> : null}
              </span>
            </button>
          );
        })}
      </div>

      {openSubIndex !== null && items[openSubIndex]?.submenu?.length ? (
        <ContextMenuSurface
          items={items[openSubIndex]!.submenu!}
          anchorX={(subRect?.right ?? pos.left + 160) + 4}
          anchorY={(subRect?.top ?? pos.top) - 4}
          isSubmenu
          parentRect={subRect}
          onCloseAll={onCloseAll}
        />
      ) : null}
    </>
  );
};

export const GlobalContextMenuLayer: React.FC = () => {
  const [menu, setMenu] = useState<ContextMenuState | null>(null);

  useEffect(() => {
    const fn: ContextMenuListener = (next) => setMenu(next);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".v-context-menu")) return;
      dismiss();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    window.addEventListener("wheel", dismiss, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("wheel", dismiss);
    };
  }, [menu]);

  if (!menu) return null;

  return (
    <ContextMenuSurface
      items={menu.items}
      anchorX={menu.x}
      anchorY={menu.y}
      onCloseAll={() => setMenu(null)}
    />
  );
};
