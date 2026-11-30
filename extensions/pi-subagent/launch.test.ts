import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { useAgentDir } from "../../tests/helpers/agent-dir.ts";
import { type AgentCfg, parseAgentDefinition } from "./config.ts";
import { buildWorkerArgv, prepareWorkerLaunch } from "./launch.ts";

function resolvedAgent(
  text: string,
  path: string,
  extensions: string[] = [],
): AgentCfg {
  return {
    ...parseAgentDefinition(text, path, "builtin"),
    extensions,
  };
}

test("buildWorkerArgv declaratively formats modes, tools, and prompt flags", () => {
  const agent = resolvedAgent(
    `---
model: openai-codex/gpt-6-luna
thinking: medium
tools: [read, grep]
disallowed_tools: [write]
---
Explore`,
    "/agents/explore.md",
    ["/ext/a.ts"],
  );
  assert.deepEqual(
    buildWorkerArgv({
      supportsView: false,
      sessionKey: "abc",
      sessionName: "Sub · explore · test",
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

  const noToolsAgent = resolvedAgent(
    "---\ntools: none\nprompt_mode: append\n---\n",
    "/agents/empty.md",
  );
  assert.deepEqual(
    buildWorkerArgv({
      executable: "custom-pi",
      supportsView: true,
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

test("prepareWorkerLaunch combines hostAppendSystemPrompt in append mode and clears it in replace mode", (t) => {
  const agentDir = useAgentDir(t);
  const cwd = join(agentDir, "project");
  mkdirSync(cwd, { recursive: true });

  const appendAgent = resolvedAgent(
    "---\nprompt_mode: append\n---\nComplete the task.",
    "/agents/worker.md",
  );
  const appendLaunch = prepareWorkerLaunch({
    sessionKey: "s1",
    cwd,
    agent: appendAgent,
    hostAppendSystemPrompt: "Use fd and rg for file search.\n",
    supportsView: false,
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

  const replaceAgent = resolvedAgent(
    "---\nprompt_mode: replace\n---\nExplore only.",
    "/agents/explore.md",
  );
  const replaceLaunch = prepareWorkerLaunch({
    sessionKey: "s2",
    cwd,
    agent: replaceAgent,
    hostAppendSystemPrompt: "Use fd and rg for file search.",
    supportsView: false,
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
