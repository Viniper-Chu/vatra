import type { AppSettings, DraftModelConfig, ModelCombo } from "./protocol";

/** 选用双模型组合时写入会话/草稿的规划与执行字段（前后端唯一映射）。 */
export function comboDualSelection(
  combo: ModelCombo,
): Pick<
  DraftModelConfig,
  | "comboId"
  | "dualModelEnabled"
  | "plannerConnectionId"
  | "plannerModelId"
  | "plannerReasoningEffort"
  | "executorConnectionId"
  | "executorModelId"
  | "executorReasoningEffort"
> {
  return {
    comboId: combo.id,
    dualModelEnabled: true,
    plannerConnectionId: combo.plannerConnectionId,
    plannerModelId: combo.plannerModelId,
    plannerReasoningEffort: combo.plannerEffort,
    executorConnectionId: combo.executorConnectionId,
    executorModelId: combo.executorModelId,
    executorReasoningEffort: combo.executorEffort,
  };
}

/** 草稿选用组合：单模型主字段同步为规划模型（界面以规划模型身份展示）。 */
export function comboDraftSelection(combo: ModelCombo): DraftModelConfig {
  return {
    ...comboDualSelection(combo),
    connectionId: combo.plannerConnectionId,
    modelId: combo.plannerModelId,
    reasoningEffort: combo.plannerEffort,
  };
}

/**
 * 默认模型设置变更后写回现有会话（及未发送草稿）的字段（前后端唯一规则）：
 * 后端据此落库，界面据此即时更新。只包含本次 `patch` 涉及的字段，显式指定的模型优先于组合。
 */
export function defaultModelSessionPatch(
  patch: Partial<AppSettings>,
  next: AppSettings,
  combos: readonly ModelCombo[],
): Partial<DraftModelConfig> {
  const out: Partial<DraftModelConfig> = {};
  if (patch.defaultDualModelEnabled !== undefined || patch.defaultComboId !== undefined) {
    const combo = next.defaultDualModelEnabled ? combos.find((c) => c.id === next.defaultComboId) : undefined;
    if (combo) {
      const { dualModelEnabled: _followsSwitch, ...models } = comboDualSelection(combo);
      Object.assign(out, models);
    } else if (!next.defaultDualModelEnabled || patch.defaultComboId !== undefined) {
      out.comboId = null;
    }
  }
  if (patch.defaultDualModelEnabled !== undefined) out.dualModelEnabled = next.defaultDualModelEnabled;
  if (patch.defaultPlannerConnectionId !== undefined) out.plannerConnectionId = next.defaultPlannerConnectionId;
  if (patch.defaultPlannerModelId !== undefined) out.plannerModelId = next.defaultPlannerModelId;
  if (patch.defaultPlannerEffort !== undefined) out.plannerReasoningEffort = next.defaultPlannerEffort;
  if (patch.defaultExecutorConnectionId !== undefined) out.executorConnectionId = next.defaultExecutorConnectionId;
  if (patch.defaultExecutorModelId !== undefined) out.executorModelId = next.defaultExecutorModelId;
  if (patch.defaultExecutorEffort !== undefined) out.executorReasoningEffort = next.defaultExecutorEffort;
  return out;
}
