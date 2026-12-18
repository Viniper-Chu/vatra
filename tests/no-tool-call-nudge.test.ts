import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStepRecord } from "../src/shared/protocol";
import {
  EMPTY_AFTER_REASONING_NUDGE_PROMPT,
  MID_ACTION_TRANSITION_NUDGE_PROMPT,
  TRUNCATED_TOOL_CALL_NUDGE_PROMPT,
  pickNoToolCallNudge,
} from "../src/backend/runtime/step-checklist";

const base = {
  finishReason: "stop",
  isForcedSummary: false,
  enableStepNudges: true,
  stepsSoFar: [] as AgentStepRecord[],
  taskSteps: undefined,
  stepText: "完成。",
  stepReasoning: "",
  hasPendingInteraction: false,
  forceCheckSteps: false,
  incompleteStepNudges: 0,
  transitionNudges: 0,
};

test("pickNoToolCallNudge：截断优先且不受步骤催促开关影响，计数用尽后放行", () => {
  const truncated = { ...base, finishReason: "truncated_tool_call", enableStepNudges: false, stepText: "", stepReasoning: "想" };
  assert.deepEqual(pickNoToolCallNudge(truncated), { prompt: TRUNCATED_TOOL_CALL_NUDGE_PROMPT, counter: "transition" });
  assert.equal(pickNoToolCallNudge({ ...truncated, transitionNudges: 3 }), null);
  assert.equal(pickNoToolCallNudge({ ...truncated, isForcedSummary: true }), null);
});

test("pickNoToolCallNudge：只想不答与半途过渡走 transition 计数，关闭开关或有待决交互时不催", () => {
  const empty = { ...base, stepText: "", stepReasoning: "推理中" };
  assert.deepEqual(pickNoToolCallNudge(empty), { prompt: EMPTY_AFTER_REASONING_NUDGE_PROMPT, counter: "transition" });
  assert.equal(pickNoToolCallNudge({ ...empty, enableStepNudges: false }), null);
  assert.equal(pickNoToolCallNudge({ ...empty, hasPendingInteraction: true }), null);
  assert.equal(pickNoToolCallNudge(base), null);
  const step: AgentStepRecord = { stepIndex: 0, content: "", toolCalls: [] } as unknown as AgentStepRecord;
  const mid = pickNoToolCallNudge({ ...base, stepsSoFar: [step], stepText: "接下来我将读取文件：" });
  assert.deepEqual(mid, { prompt: MID_ACTION_TRANSITION_NUDGE_PROMPT, counter: "transition" });
});
