import type { DraftModelConfig, ModelCombo } from "./protocol";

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
