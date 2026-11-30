import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createClonedSession } from "./clone.ts";
import {
  type AgentDefinition,
  resolveWorkerExtensions,
  SUBAGENT_DEFAULT_EXTENSIONS,
  type WorkerExtensionSource,
} from "./config.ts";
import type { SpawnOptions } from "./manager.ts";

export type WorkerLaunchConfig = Omit<
  SpawnOptions,
  "prompt" | "description" | "context"
> & {
  readonly sessionKey: string;
  readonly sessionPath?: string;
  readonly supportsView: boolean;
  readonly executable?: string;
  readonly extensionAllowlist?: readonly WorkerExtensionSource[];
  readonly agentDir?: string;
};

const VALUE_FLAGS = [
  ["sessionName", "--name"],
  ["model", "--model"],
  ["thinking", "--thinking"],
  ["systemPath", "--system-prompt"],
  ["appendPath", "--append-system-prompt"],
] as const;

function readHostAppendPrompt(
  cwd: string,
  agentDir = getAgentDir(),
): string | undefined {
  const projectPath = join(cwd, ".pi", "APPEND_SYSTEM.md");
  const candidates = [
    ...(existsSync(projectPath) &&
    SettingsManager.create(cwd, agentDir).isProjectTrusted()
      ? [projectPath]
      : []),
    ...(existsSync(join(agentDir, "APPEND_SYSTEM.md"))
      ? [join(agentDir, "APPEND_SYSTEM.md")]
      : []),
  ];
  for (const path of candidates) {
    const text = readFileSync(path, "utf8").trim();
    if (text) return text;
  }
  return undefined;
}

function preparePromptFiles(
  agent: AgentDefinition,
  cwd: string,
  agentDir?: string,
) {
  if (agent.promptMode === "append") {
    const content = [
      readHostAppendPrompt(cwd, agentDir),
      agent.systemPrompt.trim(),
    ]
      .filter(Boolean)
      .join("\n\n");
    if (!content) return {};
    const promptDirectory = mkdtempSync(join(tmpdir(), "pi-kits-prompt-"));
    const appendPath = join(promptDirectory, "system.md");
    writeFileSync(appendPath, content, { mode: 0o600 });
    return { promptDirectory, appendPath };
  }
  const promptDirectory = mkdtempSync(join(tmpdir(), "pi-kits-prompt-"));
  const systemPath = join(promptDirectory, "system.md");
  const appendPath = join(promptDirectory, "append.md");
  writeFileSync(systemPath, agent.systemPrompt, { mode: 0o600 });
  writeFileSync(appendPath, "", { mode: 0o600 });
  return { promptDirectory, systemPath, appendPath };
}

/** Pure function: map resolved worker launch config to Pi CLI argv. */
export function buildWorkerArgv(
  cfg: Pick<
    WorkerLaunchConfig,
    | "executable"
    | "supportsView"
    | "sessionKey"
    | "sessionPath"
    | "sessionName"
    | "model"
    | "thinking"
    | "agent"
  > & {
    readonly extensions: readonly string[];
    readonly systemPath?: string;
    readonly appendPath?: string;
  },
): string[] {
  const values = {
    sessionName: cfg.sessionName,
    model: cfg.agent?.model ?? cfg.model,
    thinking: cfg.agent?.thinking ?? cfg.thinking,
    systemPath: cfg.systemPath,
    appendPath: cfg.appendPath,
  };
  const tools = cfg.agent?.tools;
  return [
    cfg.executable ?? "pi",
    ...(cfg.supportsView ? [] : ["--mode", "rpc"]),
    "--no-extensions",
    ...cfg.extensions.flatMap((ext) => ["-e", ext]),
    ...(cfg.sessionPath
      ? ["--session", cfg.sessionPath]
      : ["--session-id", `subagent-${cfg.sessionKey}`]),
    ...VALUE_FLAGS.flatMap(([key, flag]) =>
      values[key] ? [flag, values[key]] : [],
    ),
    ...(tools === undefined
      ? []
      : tools.length
        ? ["--tools", tools.join(",")]
        : ["--no-tools"]),
    ...(cfg.agent?.disallowedTools?.length
      ? ["--exclude-tools", cfg.agent.disallowedTools.join(",")]
      : []),
  ];
}

/** Resolve extensions, session file, prompt files, and CLI argv for launching a worker. */
export async function prepareWorkerLaunch(cfg: WorkerLaunchConfig) {
  const extensions = await resolveWorkerExtensions(
    cfg.agent?.extensions ??
      cfg.extensionAllowlist ??
      SUBAGENT_DEFAULT_EXTENSIONS,
  );
  const sessionPath =
    cfg.sessionPath ??
    (cfg.parentSession
      ? createClonedSession(
          cfg.parentSession,
          cfg.cwd,
          `subagent-${cfg.sessionKey}`,
        )
      : SessionManager.create(cfg.cwd, undefined, {
          id: `subagent-${cfg.sessionKey}`,
        }).getSessionFile());
  const prompt = cfg.agent
    ? preparePromptFiles(cfg.agent, cfg.cwd, cfg.agentDir)
    : {};
  return {
    argv: buildWorkerArgv({ ...cfg, extensions, sessionPath, ...prompt }),
    sessionPath,
    promptDirectory: prompt.promptDirectory,
  };
}
