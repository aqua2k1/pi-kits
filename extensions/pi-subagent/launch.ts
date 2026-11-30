import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createClonedSession, type ParentSessionSnapshot } from "./clone.ts";
import type { AgentCfg } from "./config.ts";

export interface WorkerLaunchConfig {
  readonly cwd: string;
  readonly sessionKey: string;
  readonly sessionPath?: string;
  readonly sessionName?: string;
  readonly agent: AgentCfg;
  readonly hostAppendSystemPrompt?: string;
  readonly parentSession?: ParentSessionSnapshot;
  readonly supportsView: boolean;
  readonly executable?: string;
}

const VALUE_FLAGS = [
  ["sessionName", "--name"],
  ["model", "--model"],
  ["thinking", "--thinking"],
  ["systemPath", "--system-prompt"],
  ["appendPath", "--append-system-prompt"],
] as const;

function preparePromptFiles(agent: AgentCfg, hostAppendSystemPrompt?: string) {
  if (agent.promptMode === "append") {
    const content = [hostAppendSystemPrompt?.trim(), agent.systemPrompt.trim()]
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
    | "agent"
  > & {
    readonly systemPath?: string;
    readonly appendPath?: string;
  },
): string[] {
  const { agent } = cfg;
  const values = {
    sessionName: cfg.sessionName,
    model: agent.model,
    thinking: agent.thinking,
    systemPath: cfg.systemPath,
    appendPath: cfg.appendPath,
  };
  return [
    cfg.executable ?? "pi",
    ...(cfg.supportsView ? [] : ["--mode", "rpc"]),
    "--no-extensions",
    ...agent.extensions.flatMap((ext) => ["-e", ext]),
    ...(cfg.sessionPath
      ? ["--session", cfg.sessionPath]
      : ["--session-id", `subagent-${cfg.sessionKey}`]),
    ...VALUE_FLAGS.flatMap(([key, flag]) =>
      values[key] ? [flag, values[key]] : [],
    ),
    ...(agent.tools === undefined
      ? []
      : agent.tools.length
        ? ["--tools", agent.tools.join(",")]
        : ["--no-tools"]),
    ...(agent.disallowedTools?.length
      ? ["--exclude-tools", agent.disallowedTools.join(",")]
      : []),
  ];
}

/** Prepare session file, prompt files, and CLI argv for launching a worker. */
export function prepareWorkerLaunch(cfg: WorkerLaunchConfig) {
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
  const prompt = preparePromptFiles(cfg.agent, cfg.hostAppendSystemPrompt);
  return {
    argv: buildWorkerArgv({ ...cfg, sessionPath, ...prompt }),
    sessionPath,
    promptDirectory: prompt.promptDirectory,
  };
}
