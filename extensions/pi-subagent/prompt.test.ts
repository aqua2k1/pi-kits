import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applySubagentPrompt,
  loadSubagentGuidance,
  SUBAGENT_PROMPT_SECTION,
} from "./prompt.ts";

test("loadSubagentGuidance loads built-in markdown and handles missing or blank files", (t) => {
  const builtin = loadSubagentGuidance();
  assert.ok(builtin?.includes("subagent"));

  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-prompt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(loadSubagentGuidance(join(dir, "missing.md")), undefined);

  const blankPath = join(dir, "blank.md");
  writeFileSync(blankPath, "  \n\t\n");
  assert.equal(loadSubagentGuidance(blankPath), undefined);
});

test("applySubagentPrompt writes the subagent section idempotently and preserves others", () => {
  const sections: Record<string, string> = { docs: "Keep docs" };
  applySubagentPrompt(sections, "  Use subagent wisely.  ");
  assert.deepEqual(sections, {
    docs: "Keep docs",
    [SUBAGENT_PROMPT_SECTION]: "Use subagent wisely.",
  });

  applySubagentPrompt(sections, "Use subagent wisely.");
  assert.deepEqual(sections, {
    docs: "Keep docs",
    [SUBAGENT_PROMPT_SECTION]: "Use subagent wisely.",
  });

  const untouched: Record<string, string> = { docs: "Keep docs" };
  applySubagentPrompt(untouched, "   ");
  applySubagentPrompt(untouched, undefined);
  assert.deepEqual(untouched, { docs: "Keep docs" });
});
