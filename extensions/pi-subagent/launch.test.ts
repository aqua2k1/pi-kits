import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { useAgentDir } from "../../tests/helpers/agent-dir.ts";
import { parseAgentDefinition } from "./config.ts";
import { buildWorkerArgv, prepareWorkerLaunch } from "./launch.ts";

test("buildWorkerArgv declaratively formats modes, tools, and prompt flags", () => {
  const agent = parseAgentDefinition(
    `---
model: openai-codex/gpt-6-luna
thinking: medium
tools: [read, grep]
disallowed_tools: [write]
---
Explore`,
    "/agents/explore.md",
    "builtin",
  );
  assert.deepEqual(
    buildWorkerArgv({
      supportsView: false,
      extensions: ["/ext/a.ts"],
      sessionKey: "abc",
      sessionName: "Sub · explore · test",
      model: "fallback/model",
      thinking: "low",
      agent,
      systemPath: "/tmp/system.md",
      appendPath: "/tmp/append.md",
    }),
    [
      "pi",
      "--mode",
      "rpc",
      "--no-extensions",
      "-e",
      "/ext/a.ts",
      "--session-id",
      "subagent-abc",
      "--name",
      "Sub · explore · test",
      "--model",
      "openai-codex/gpt-6-luna",
      "--thinking",
      "medium",
      "--system-prompt",
      "/tmp/system.md",
      "--append-system-prompt",
      "/tmp/append.md",
      "--tools",
      "read,grep",
      "--exclude-tools",
      "write",
    ],
  );

  const noToolsAgent = parseAgentDefinition(
    "---\ntools: none\nprompt_mode: append\n---\n",
    "/agents/empty.md",
    "builtin",
  );
  assert.deepEqual(
    buildWorkerArgv({
      executable: "custom-pi",
      supportsView: true,
      extensions: [],
      sessionPath: "/tmp/session.jsonl",
      sessionKey: "abc",
      agent: noToolsAgent,
    }),
    [
      "custom-pi",
      "--no-extensions",
      "--session",
      "/tmp/session.jsonl",
      "--no-tools",
    ],
  );
});

test("prepareWorkerLaunch inherits host APPEND_SYSTEM.md in append mode and clears it in replace mode", async (t) => {
  const agentDir = useAgentDir(t);
  const cwd = join(agentDir, "project");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(agentDir, "APPEND_SYSTEM.md"),
    "Use fd and rg for file search.\n",
  );

  const appendAgent = parseAgentDefinition(
    "---\nprompt_mode: append\n---\nComplete the task.",
    "/agents/worker.md",
    "builtin",
  );
  const appendLaunch = await prepareWorkerLaunch({
    sessionKey: "s1",
    cwd,
    agentDir,
    agent: appendAgent,
    supportsView: false,
    extensionAllowlist: [],
  });
  t.after(() => {
    if (appendLaunch.promptDirectory) {
      rmSync(appendLaunch.promptDirectory, { recursive: true, force: true });
    }
  });
  const appendIdx = appendLaunch.argv.indexOf("--append-system-prompt");
  assert.ok(appendIdx > -1);
  assert.equal(appendLaunch.argv.indexOf("--system-prompt"), -1);
  assert.equal(
    readFileSync(appendLaunch.argv[appendIdx + 1], "utf8"),
    "Use fd and rg for file search.\n\nComplete the task.",
  );

  const replaceAgent = parseAgentDefinition(
    "---\nprompt_mode: replace\n---\nExplore only.",
    "/agents/explore.md",
    "builtin",
  );
  const replaceLaunch = await prepareWorkerLaunch({
    sessionKey: "s2",
    cwd,
    agentDir,
    agent: replaceAgent,
    supportsView: false,
    extensionAllowlist: [],
  });
  t.after(() => {
    if (replaceLaunch.promptDirectory) {
      rmSync(replaceLaunch.promptDirectory, { recursive: true, force: true });
    }
  });
  const sysIdx = replaceLaunch.argv.indexOf("--system-prompt");
  const repAppendIdx = replaceLaunch.argv.indexOf("--append-system-prompt");
  assert.ok(sysIdx > -1 && repAppendIdx > -1);
  assert.equal(
    readFileSync(replaceLaunch.argv[sysIdx + 1], "utf8"),
    "Explore only.",
  );
  assert.equal(readFileSync(replaceLaunch.argv[repAppendIdx + 1], "utf8"), "");
});
