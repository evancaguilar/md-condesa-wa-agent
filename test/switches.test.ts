import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { RELEASE_SWITCHES, isReleaseSwitch, switchNote, switchStates } from "../src/services/switches.js";

// Tests run from the repo root.
const SRC_DIRS = ["src", "src/brain", "src/cron", "src/pipeline", "src/services", "src/routes"];

function sources(): string[] {
  const out: string[] = [];
  for (const dir of SRC_DIRS) {
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".ts") && name !== "switches.ts") out.push(`${dir}/${name}`);
    }
  }
  return out;
}

test("every listed switch is a key the code actually reads (the list cannot drift)", () => {
  const all = sources()
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");
  for (const s of RELEASE_SWITCHES) assert.ok(all.includes(s.key), `no code reads kv «${s.key}»`);
  assert.equal(new Set(RELEASE_SWITCHES.map((s) => s.key)).size, RELEASE_SWITCHES.length);
});

test("switchStates: missing = on, \"0\" = off, anything else = on", () => {
  const states = switchStates([
    { key: "claims_check_enabled", value: "0" },
    { key: "ack_gate_enabled", value: "1" },
    { key: "not_a_switch", value: "0" },
  ]);
  assert.equal(states.length, RELEASE_SWITCHES.length);
  const by = new Map(states.map((s) => [s.key, s.on]));
  assert.equal(by.get("claims_check_enabled"), false);
  assert.equal(by.get("ack_gate_enabled"), true);
  assert.equal(by.get("night_best_bet"), true);
});

test("isReleaseSwitch: only whitelisted keys can be flipped through the route", () => {
  assert.equal(isReleaseSwitch("night_best_bet"), true);
  for (const k of ["training_wheels", "auto_send_enabled", "bot_enabled", "", null, 3]) assert.equal(isReleaseSwitch(k), false);
});

test("switchNote names the switch, who flipped it and, when off, what stops", () => {
  const sw = RELEASE_SWITCHES.find((s) => s.key === "no_show_evidence_gate")!;
  assert.match(switchNote(sw, false, "evan"), /APAGADO por evan\. .*no pudiste llegar/);
  assert.match(switchNote(sw, true, "evan"), /ENCENDIDO por evan/);
});
