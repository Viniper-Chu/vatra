import assert from "node:assert/strict";
import test from "node:test";
import { NEW_CURRICULUM_BREAKDOWN, NEW_CURRICULUM_SHAPE, NEW_CURRICULUM_TOTALS } from "../src/backend/exam-validation";
import { EXAM_GUIDANCE } from "../src/backend/runtime/exam-workflow";

test("新课标蓝图单源：工具说明、工作流提示与校验器由同一张分值表派生", () => {
  assert.equal(NEW_CURRICULUM_TOTALS, "共 19 题、150 分");
  assert.equal(NEW_CURRICULUM_SHAPE, "8+3+3+5、150 分");
  assert.equal(NEW_CURRICULUM_BREAKDOWN, "8 道单选×5、3 道多选×6、3 道填空×5、5 道解答(13/15/15/17/17)");
  assert.ok(EXAM_GUIDANCE.includes(NEW_CURRICULUM_BREAKDOWN + "，" + NEW_CURRICULUM_TOTALS));
});
