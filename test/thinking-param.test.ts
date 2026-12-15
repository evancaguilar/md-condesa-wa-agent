// claude-sonnet-5-5 rejects thinking:{type:"disabled"}; its thinking-off
// setting is {type:"between_tools"}. Other models keep "disabled".

import { test } from "node:test";
import assert from "node:assert/strict";
import { thinkingParam } from "../src/brain/claude.js";

test("adaptive is passed through on every model", () => {
  for (const m of ["claude-sonnet-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
    assert.deepEqual(thinkingParam(m, { type: "adaptive" }), { type: "adaptive" });
  }
});

test("thinking off: between_tools on Sonnet 5.5, disabled elsewhere", () => {
  assert.deepEqual(thinkingParam("claude-sonnet-5-5", undefined), { type: "between_tools" });
  assert.deepEqual(thinkingParam("claude-sonnet-5-5", { type: "disabled" }), { type: "between_tools" });
  assert.deepEqual(thinkingParam("claude-sonnet-5", undefined), { type: "disabled" });
  assert.deepEqual(thinkingParam("claude-sonnet-5", { type: "disabled" }), { type: "disabled" });
});
