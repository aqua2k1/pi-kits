import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  composePatch,
  formatAvailableAgents,
  loadAgentDefinitions,
  parseAgentDefinition,
  parseAgentLayer,
  resolveAgentCfg,
  resolveAgentDefinition,
  resolveWorkerExtensions,
} from "./config.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  const agentDir = join(dir, "agent");
  const builtinDir = join(dir, "builtin");
  return {
    cwd,
    agentDir,
    builtinDir,
    file(scope: "builtin" | "global" | "project", name: string, body: string) {
      const target =
        scope === "builtin"
          ? builtinDir
          : scope === "global"
            ? join(agentDir, "agents")
            : join(cwd, ".pi", "agent", "agents");
      mkdirSync(target, { recursive: true });
      const filePath = join(target, name);
      writeFileSync(filePath, body);
      return filePath;
    },
  };
}

test("agent layers merge case-insensitively with priority project > global > builtin", (t) => {
  const f = fixture(t);
  assert.equal(loadAgentDefinitions(f.cwd, f.agentDir, f.builtinDir).size, 0);
  assert.throws(
    () => resolveAgentDefinition(f.cwd, "Explore", f.agentDir, f.builtinDir),
    /Unknown subagent type/,
  );

  const builtinPath = f.file(
    "builtin",
    "reviewer.md",
    `---
description: Builtin reviewer
display_name: Builtin Reviewer
model: builtin-model
thinking: low
tools: [read, grep]
disallowed_tools: [write]
prompt_mode: append
---
Builtin prompt`,
  );
  const globalPath = f.file(
    "global",
    "Reviewer.md",
    `---
model: global-model
thinking: high
tools: [read]
---`,
  );
  f.file("global", "other.md", "Other prompt");
  const projectPath = f.file(
    "project",
    "reviewer.md",
    `---
description: Project reviewer
---
Project prompt`,
  );

  const agents = loadAgentDefinitions(f.cwd, f.agentDir, f.builtinDir);
  assert.equal(agents.size, 2);
  const reviewer = resolveAgentDefinition(
    f.cwd,
    "REVIEWER",
    f.agentDir,
    f.builtinDir,
  );
  assert.equal(reviewer.source, "project");
  assert.equal(reviewer.sourcePath, projectPath);
  assert.deepEqual(reviewer.sourcePaths, [
    builtinPath,
    globalPath,
    projectPath,
  ]);
  assert.equal(reviewer.description, "Project reviewer");
  assert.equal(reviewer.displayName, "Builtin Reviewer");
  assert.equal(reviewer.model, "global-model");
  assert.equal(reviewer.thinking, "high");
  assert.deepEqual(reviewer.tools, ["read"]);
  assert.deepEqual(reviewer.disallowedTools, ["write"]);
  assert.equal(reviewer.promptMode, "append");
  assert.equal(reviewer.systemPrompt, "Project prompt");
  assert.equal(
    formatAvailableAgents(f.cwd, f.agentDir, f.builtinDir),
    " Configured agents: reviewer (Project reviewer), other (other).",
  );
});

test("blank higher-layer body inherits lower-layer body and can disable builtin agents", (t) => {
  const f = fixture(t);
  f.file(
    "builtin",
    "explorer.md",
    "---\ndescription: Code explorer\nmodel: builtin-model\n---\nExplore read-only.",
  );
  f.file("global", "explorer.md", "---\nmodel: fast-model\n---\n   ");

  const resolved = resolveAgentDefinition(
    f.cwd,
    "explorer",
    f.agentDir,
    f.builtinDir,
  );
  assert.equal(resolved.source, "global");
  assert.equal(resolved.model, "fast-model");
  assert.equal(resolved.description, "Code explorer");
  assert.equal(resolved.systemPrompt, "Explore read-only.");

  f.file("project", "explorer.md", "---\nenabled: false\n---\n");
  assert.throws(
    () => resolveAgentDefinition(f.cwd, "explorer", f.agentDir, f.builtinDir),
    /Subagent type is disabled: explorer/,
  );
  assert.equal(formatAvailableAgents(f.cwd, f.agentDir, f.builtinDir), "");
});

test("YAML null explicitly resets lower-layer fields and composePatch is associative", (t) => {
  const f = fixture(t);
  f.file(
    "builtin",
    "worker.md",
    `---
description: Builtin worker
display_name: Worker
model: builtin-model
thinking: high
tools: [read, grep]
disallowed_tools: [write]
extensions: [builtin:tool-search]
run_in_background: false
inherit_context: true
prompt_mode: append
enabled: false
---
Builtin body`,
  );
  f.file(
    "global",
    "worker.md",
    `---
model: null
thinking: ~
tools:
disallowed_tools: null
extensions: null
run_in_background: null
inherit_context: null
display_name: null
description: null
enabled: null
---`,
  );

  const worker = resolveAgentDefinition(
    f.cwd,
    "worker",
    f.agentDir,
    f.builtinDir,
  );
  assert.equal(worker.description, "worker");
  assert.equal(worker.displayName, undefined);
  assert.equal(worker.model, undefined);
  assert.equal(worker.thinking, undefined);
  assert.equal(worker.tools, undefined);
  assert.equal(worker.disallowedTools, undefined);
  assert.equal(worker.extensions, undefined);
  assert.equal(worker.runInBackground, undefined);
  assert.equal(worker.inheritContext, false);
  assert.equal(worker.enabled, true);
  assert.equal(worker.promptMode, "append");
  assert.equal(worker.systemPrompt, "Builtin body");

  // Resetting prompt_mode to null falls back to replace, requiring a non-empty merged body.
  f.file("builtin", "append-only.md", "---\nprompt_mode: append\n---\n");
  f.file("project", "append-only.md", "---\nprompt_mode: null\n---\n");
  assert.throws(
    () => loadAgentDefinitions(f.cwd, f.agentDir, f.builtinDir),
    /replace prompt_mode requires a non-empty agent body/,
  );

  // Associativity check: compose(compose(a, b), c) === compose(a, compose(b, c))
  const a = parseAgentLayer(
    "---\nmodel: m1\nthinking: low\ntools: [read]\n---\nA",
    "/builtin/x.md",
    "builtin",
  ).patch;
  const b = parseAgentLayer(
    "---\nmodel: null\nthinking: high\n---\n",
    "/global/x.md",
    "global",
  ).patch;
  const c = parseAgentLayer(
    "---\nthinking: null\ntools: [bash]\n---\nC",
    "/project/x.md",
    "project",
  ).patch;
  assert.deepEqual(
    composePatch(composePatch(a, b), c),
    composePatch(a, composePatch(b, c)),
  );
});

test("flattened frontmatter parses tools, disallowed_tools, prompt_mode, inherit_context, and extensions", () => {
  const agent = parseAgentDefinition(
    `---
description: Security reviewer
display_name: Auditor
model: provider/model
thinking: high
tools: [read, bash, read]
disallowed_tools: edit, write
prompt_mode: append
inherit_context: true
extensions:
  - builtin:codemode
  - source: /pkg/root
    extensions: [pi-web-kits]
enabled: false
run_in_background: false
---

Review carefully.
`,
    "/agents/auditor.md",
    "global",
  );
  assert.equal(agent.name, "auditor");
  assert.equal(agent.description, "Security reviewer");
  assert.equal(agent.displayName, "Auditor");
  assert.equal(agent.model, "provider/model");
  assert.equal(agent.thinking, "high");
  assert.deepEqual(agent.tools, ["read", "bash"]);
  assert.deepEqual(agent.disallowedTools, ["edit", "write"]);
  assert.equal(agent.promptMode, "append");
  assert.equal(agent.inheritContext, true);
  assert.deepEqual(agent.extensions, [
    "builtin:codemode",
    { source: "/pkg/root", extensions: ["pi-web-kits"] },
  ]);
  assert.equal(agent.enabled, false);
  assert.equal(agent.runInBackground, false);
  assert.equal(agent.systemPrompt, "Review carefully.");

  const noTools = parseAgentDefinition(
    "---\ntools: none\nprompt_mode: append\n---\n",
    "/agents/empty.md",
    "global",
  );
  assert.deepEqual(noTools.tools, []);
  assert.equal(noTools.promptMode, "append");
});

test("invalid frontmatter values and empty replace body fail closed", () => {
  assert.throws(
    () => parseAgentDefinition("---\n---\n   ", "/agents/empty.md", "global"),
    /replace prompt_mode requires a non-empty agent body/,
  );
  assert.throws(
    () =>
      parseAgentDefinition(
        "---\nprompt_mode: invalid\n---\nBody",
        "/agents/bad.md",
        "global",
      ),
    /prompt_mode must be replace or append/,
  );
  assert.throws(
    () =>
      parseAgentDefinition(
        "---\ninherit_context: yes\n---\nBody",
        "/agents/bad.md",
        "global",
      ),
    /inherit_context must be a boolean/,
  );
  assert.throws(
    () =>
      parseAgentDefinition(
        '---\ntools: ["a,b"]\n---\nBody',
        "/agents/bad.md",
        "global",
      ),
    /invalid tool name/,
  );
  assert.throws(
    () =>
      parseAgentDefinition(
        '---\nextensions: [""]\n---\nBody',
        "/agents/bad.md",
        "global",
      ),
    /extensions must be a valid extension source list/,
  );
});

test("built-in agents directory loads explore, web, and worker", (t) => {
  const f = fixture(t);
  const builtins = loadAgentDefinitions(f.cwd, f.agentDir);
  assert.deepEqual([...builtins.keys()].sort(), ["explore", "web", "worker"]);
  for (const agent of builtins.values()) {
    assert.equal(agent.source, "builtin");
    assert.equal(agent.enabled, true);
    assert.ok(agent.systemPrompt.length > 0);
  }
});

test("resolveWorkerExtensions resolves package extensionResources and bare installed resource names", async (t) => {
  assert.deepEqual(await resolveWorkerExtensions([]), []);
  assert.deepEqual(
    await resolveWorkerExtensions([
      { source: root, extensions: ["pi-open", "pi-ask"] },
    ]),
    [
      join(root, "extensions/pi-open/index.ts"),
      join(root, "extensions/pi-ask/index.ts"),
    ],
  );

  const f = fixture(t);
  mkdirSync(f.cwd, { recursive: true });
  mkdirSync(f.agentDir, { recursive: true });
  writeFileSync(
    join(f.agentDir, "settings.json"),
    JSON.stringify({ packages: [root] }),
  );
  assert.deepEqual(
    await resolveWorkerExtensions(["pi-server-tools"], f.cwd, f.agentDir),
    [join(root, "extensions/pi-server-tools/index.ts")],
  );

  // Ambiguous bare name across two installed packages fails with disambiguation guidance.
  const pkgA = join(f.cwd, "pkg-a");
  const pkgB = join(f.cwd, "pkg-b");
  for (const dir of [pkgA, pkgB]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ext.ts"), "export default function () {}\n");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: dir.endsWith("a") ? "pkg-a" : "pkg-b",
        keywords: ["pi-package"],
        extensionResources: { dup: "./ext.ts" },
        pi: { extensions: ["./ext.ts"] },
      }),
    );
  }
  writeFileSync(
    join(f.agentDir, "settings.json"),
    JSON.stringify({ packages: [pkgA, pkgB] }),
  );
  await assert.rejects(
    resolveWorkerExtensions(["dup"], f.cwd, f.agentDir),
    /Ambiguous extension resource dup/,
  );

  // resolveAgentCfg merges host fallback model/thinking and concrete extension paths.
  f.file("project", "custom.md", "Custom body");
  const resolved = await resolveAgentCfg(
    f.cwd,
    "custom",
    {
      model: "host/model",
      thinking: "high",
      extensionAllowlist: [{ source: root, extensions: ["pi-ask"] }],
    },
    f.agentDir,
    f.builtinDir,
  );
  assert.equal(resolved.model, "host/model");
  assert.equal(resolved.thinking, "high");
  assert.deepEqual(resolved.extensions, [
    join(root, "extensions/pi-ask/index.ts"),
  ]);
});
