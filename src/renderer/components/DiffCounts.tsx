import React from "react";

/**
 * 行级增删统计（+N / -M，零值不显示）。默认两者皆为零时不渲染外层；
 * `keepEmpty` 用于需要固定占位的标题栏。
 */
export const DiffCounts: React.FC<{ added: number; removed: number; className: string; keepEmpty?: boolean }> = ({
  added,
  removed,
  className,
  keepEmpty = false,
}) => {
  if (!keepEmpty && added <= 0 && removed <= 0) return null;
  return (
    <span className={className}>
      {added > 0 ? <span className="v-diff-add">+{added}</span> : null}
      {removed > 0 ? <span className="v-diff-del">-{removed}</span> : null}
    </span>
  );
};
