import React from "react";

/** 开关控件的唯一实现；`label` 供读屏使用，`title` 为可选的悬停说明。 */
export const Switch: React.FC<{
  checked: boolean;
  label: string;
  title?: string;
  onToggle: () => void;
}> = ({ checked, label, title, onToggle }) => (
  <button
    type="button"
    role="switch"
    aria-label={label}
    aria-checked={checked}
    title={title}
    className="v-switch"
    data-checked={checked ? "true" : "false"}
    onClick={onToggle}
  >
    <span className="v-switch-thumb" />
  </button>
);
