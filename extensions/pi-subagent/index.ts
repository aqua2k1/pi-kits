import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type AgentToolUpdateCallback,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DOCKED_PANEL_CLOSED,
  DOCKED_PANEL_OPENED,
} from "../../shared/ui/docked-panel/index.ts";
import {
  formatAgentParameterDescription,
  formatAvailableAgents,
  resolveAgentCfg,
  SUBAGENT_DEFAULT_EXTENSIONS,
} from "./config.ts";
import type { Executor } from "./execute/index.ts";
import { resolveExecutor } from "./execute/resolve.ts";
import {
  type AgentStatus,
  createSubagentManager,
  type Manager,
} from "./manager.ts";
import { applySubagentPrompt, loadSubagentGuidance } from "./prompt.ts";
import { formatProgressLine, formatSnapshotText } from "./ui/presentation.ts";
import {
  renderSubagentNotification,
  renderSubagentResult,
  subagentCallRenderer,
} from "./ui/renderers.ts";
import {
  createSubagentStatusWidget,
  type SubagentStatusWidget,
} from "./ui/status-widget.ts";
import { showSubagentViews, type ViewActionResult } from "./ui/views.ts";

const namespace = {
  name: "pi-subagent",
  description:
    "Delegate tasks to independent agent sessions and manage their lifecycle and results.",
};

const BASE_SUBAGENT_DESCRIPTION =
  "Send a task to an independent subagent session. Omit `id` to start a new session; provide `id` to steer a running session or resume a finished one (automatically restarting from its saved session file if the worker was released).";

const PROGRESS_THROTTLE_MS = 300;

const SubagentOutputSchema = Type.Object({
  id: Type.String(),
  description: Type.String(),
  subagentType: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  status: Type.Union([
    Type.Literal("queued"),
    Type.Literal("starting"),
    Type.Literal("running"),
    Type.Literal("stopping"),
    Type.Literal("disconnected"),
    Type.Literal("completed"),
    Type.Literal("stopped"),
    Type.Literal("error"),
  ]),
  round: Type.Optional(Type.Number()),
  sessionState: Type.Optional(
    Type.Union([
      Type.Literal("idle"),
      Type.Literal("running"),
      Type.Literal("interactive"),
      Type.Literal("disconnected"),
      Type.Literal("closed"),
    ]),
  ),
  sessionActivity: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  truncated: Type.Optional(Type.Boolean()),
  sessionPath: Type.Optional(Type.String()),
  hint: Type.Optional(Type.String()),
  result: Type.Optional(Type.String()),
});

function progressResult(snapshot: AgentStatus) {
  const { result: _omit, ...lightDetails } = snapshot;
  return {
    content: [{ type: "text" as const, text: formatProgressLine(snapshot) }],
    details: lightDetails as AgentStatus,
  };
}

function toolResult(snapshot: AgentStatus) {
  const structuredContent = {
    id: snapshot.id,
    description: snapshot.description,
    ...(snapshot.subagentType ? { subagentType: snapshot.subagentType } : {}),
    ...(snapshot.cwd ? { cwd: snapshot.cwd } : {}),
    status: snapshot.status,
    ...(snapshot.round !== undefined ? { round: snapshot.round } : {}),
    ...(snapshot.sessionState ? { sessionState: snapshot.sessionState } : {}),
    ...(snapshot.sessionActivity
      ? { sessionActivity: snapshot.sessionActivity }
      : {}),
    ...(snapshot.error ? { error: snapshot.error } : {}),
    ...(snapshot.truncated ? { truncated: true } : {}),
    ...(snapshot.sessionPath ? { sessionPath: snapshot.sessionPath } : {}),
    ...(snapshot.hint ? { hint: snapshot.hint } : {}),
    ...(snapshot.result !== undefined ? { result: snapshot.result } : {}),
  };
  return {
    content: [{ type: "text" as const, text: formatSnapshotText(snapshot) }],
    structuredContent,
    details: snapshot,
  };
}

async function waitWithProgress(
  manager: Manager,
  id: string,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<AgentStatus> | undefined,
): Promise<AgentStatus> {
  if (!onUpdate) return manager.result(id, true, signal);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let lastEmitAt = 0;
  let lastKey = "";

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const emit = () => {
    dirty = false;
    const snap = manager.list().find((agent) => agent.id === id);
    if (!snap) return;
    const key = [
      snap.status,
      snap.sessionState ?? "",
      snap.round ?? 0,
      snap.sessionActivity ?? "",
      snap.error ?? "",
    ].join("|");
    if (key === lastKey) return;
    lastKey = key;
    lastEmitAt = Date.now();
    onUpdate(progressResult(snap));
  };

  const schedule = () => {
    dirty = true;
    const delayMs = PROGRESS_THROTTLE_MS - (Date.now() - lastEmitAt);
    if (delayMs <= 0) {
      clearTimer();
      emit();
      return;
    }
    timer ??= setTimeout(() => {
      timer = undefined;
      if (dirty) emit();
    }, delayMs);
  };

  emit();
  const unsubscribe = manager.subscribe(schedule);
  try {
    return await manager.result(id, true, signal);
  } finally {
    unsubscribe();
    clearTimer();
  }
}

export function registerSubagents(
  pi: ExtensionAPI,
  executor: Executor,
  maxConcurrent = 4,
  extensionAllowlist: Parameters<typeof resolveAgentCfg>[2] extends infer D
    ? D extends { readonly extensionAllowlist?: infer E }
      ? E
      : never
    : never = SUBAGENT_DEFAULT_EXTENSIONS,
  createManager: typeof createSubagentManager = createSubagentManager,
): void {
  pi.registerMessageRenderer(
    "subagent-notification",
    renderSubagentNotification,
  );
  let manager: Manager | undefined;
  let status: SubagentStatusWidget | undefined;
  let context: ExtensionContext | undefined;
  let hostAppendSystemPrompt = "";
  let shutdown: Promise<void> | undefined;

  const getManager = (ctx?: ExtensionContext) => {
    if (shutdown) throw new Error("Subagent manager is shutting down.");
    context = ctx ?? context;
    manager ??= createManager(executor, {
      maxConcurrent,
      onSessionUpdate(snapshot) {
        const update = snapshot.interaction;
        if (!update) return;
        pi.sendMessage(
          {
            customType: "subagent-notification",
            content: [
              {
                type: "text",
                text: `Subagent user interaction ${update.outcome}. ${update.hasReply ? "Latest reply updated; managed task status/round are unchanged." : "No new reply; the previous result is retained."}${update.error ? ` Error: ${update.error}` : ""}`,
              },
              ...toolResult(snapshot).content,
            ],
            display: true,
            details: snapshot,
          },
          { triggerTurn: false },
        );
      },
      onComplete(snapshot) {
        pi.sendMessage(
          {
            customType: "subagent-notification",
            content: toolResult(snapshot).content,
            display: true,
            details: snapshot,
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      },
    });
    if (!status) {
      const current = manager;
      status = createSubagentStatusWidget(manager, undefined, async (id) => {
        await current.openView(id);
      });
    }
    if (context?.mode === "tui") status.bind(context.ui);
    return manager;
  };

  const agentParameter: ReturnType<
    typeof Type.Optional<ReturnType<typeof Type.String>>
  > & {
    description?: string;
  } = Type.Optional(
    Type.String({
      minLength: 1,
      description: formatAgentParameterDescription(process.cwd()),
    }),
  );

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    agentParameter.description = formatAgentParameterDescription(ctx.cwd);
    if (ctx.mode === "tui") status?.bind(ctx.ui);
  });

  pi.on("before_agent_start", (event) => {
    hostAppendSystemPrompt = event.systemPromptOptions.appendSystemPrompt ?? "";
    applySubagentPrompt(
      event.systemPromptOptions.sections,
      loadSubagentGuidance(),
    );
  });

  pi.registerTool(
    defineTool({
      name: "subagent",
      namespace,
      label: "Subagent",
      renderCall: subagentCallRenderer("Subagent", (id) =>
        manager?.list().find((agent) => agent.id === id),
      ),
      renderResult: renderSubagentResult,
      outputSchema: SubagentOutputSchema,
      description: BASE_SUBAGENT_DESCRIPTION,
      prepareLoadout() {
        const currentCwd = context?.cwd ?? process.cwd();
        agentParameter.description =
          formatAgentParameterDescription(currentCwd);
        const suffix = formatAvailableAgents(currentCwd);
        return suffix
          ? {
              descriptions: {
                subagent: `${BASE_SUBAGENT_DESCRIPTION}${suffix}`,
              },
            }
          : undefined;
      },
      parameters: Type.Object({
        prompt: Type.String({
          minLength: 1,
          maxLength: 100_000,
          pattern: "\\S",
          description:
            "Task instructions, follow-up request, or steering guidance; not a system prompt.",
        }),
        id: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Existing subagent ID (e.g. 'sub-1') to steer or resume. Omit to start a new session.",
          }),
        ),
        agent: agentParameter,
        description: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 200,
            description:
              "Short task title for status displays; defaults to a summary of the prompt.",
          }),
        ),
        cwd: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Working directory for a new session; defaults to the parent working directory. Relative paths resolve against the parent directory.",
          }),
        ),
        background: Type.Optional(
          Type.Boolean({
            default: true,
            description:
              "Return immediately with the subagent ID (default true), or wait for completion when false. Agent configuration takes precedence.",
          }),
        ),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        signal?.throwIfAborted();
        const current = getManager(ctx);
        if (params.id) {
          const snapshot = await current.send(params.id, {
            prompt: params.prompt,
            description: params.description,
          });
          const runInBackground =
            current.backgroundPreference(params.id) ?? params.background;
          if (runInBackground !== false || snapshot.status === "running") {
            return toolResult(snapshot);
          }
          return toolResult(
            await waitWithProgress(current, snapshot.id, signal, onUpdate),
          );
        }

        const cwd = resolve(ctx.cwd, params.cwd ?? ".");
        try {
          if (!statSync(cwd).isDirectory()) {
            throw new Error("Not a directory.");
          }
        } catch (cause) {
          throw new Error(
            `Invalid subagent cwd: ${cwd}. Must be an existing directory.`,
            { cause },
          );
        }
        if (!params.agent?.trim()) {
          throw new Error(
            `Missing required parameter 'agent' when starting a new subagent session.${formatAvailableAgents(ctx.cwd)}`,
          );
        }
        const agent = await resolveAgentCfg(ctx.cwd, params.agent, {
          model: ctx.model
            ? `${ctx.model.provider}/${ctx.model.id}`
            : undefined,
          thinking: pi.getThinkingLevel(),
          extensionAllowlist,
        });
        const snapshot = current.spawn({
          context: ctx.sessionManager,
          agent,
          hostAppendSystemPrompt: hostAppendSystemPrompt || undefined,
          prompt: params.prompt,
          description: params.description,
          cwd,
        });
        if ((agent.runInBackground ?? params.background) !== false) {
          return toolResult(snapshot);
        }
        return toolResult(
          await waitWithProgress(current, snapshot.id, signal, onUpdate),
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "subagent_ctl",
      namespace,
      label: "Subagent control",
      renderCall: subagentCallRenderer("Subagent control", (id) =>
        manager?.list().find((agent) => agent.id === id),
      ),
      renderResult: renderSubagentResult,
      outputSchema: SubagentOutputSchema,
      description:
        "Control or inspect an existing subagent session by ID: 'wait' until the active round finishes, check 'status' immediately, or 'stop' the queued/running round.",
      parameters: Type.Object({
        id: Type.String({
          minLength: 1,
          description: "Target subagent ID (e.g. 'sub-1').",
        }),
        action: Type.Union(
          [Type.Literal("wait"), Type.Literal("status"), Type.Literal("stop")],
          {
            description:
              "Control action: 'wait' blocks until completion and returns the result; 'status' returns current state immediately; 'stop' cancels the active round.",
          },
        ),
      }),
      async execute(_id, params, signal, onUpdate, ctx) {
        const current = getManager(ctx);
        if (params.action === "stop") {
          return toolResult(current.stop(params.id));
        }
        if (params.action === "wait") {
          return toolResult(
            await waitWithProgress(current, params.id, signal, onUpdate),
          );
        }
        return toolResult(await current.result(params.id, false, signal));
      },
    }),
  );

  pi.registerCommand("subagent:views", {
    description: "Inspect and control subagents and their terminal views",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Subagent views require interactive Pi.", "error");
        return;
      }
      try {
        const current = getManager(ctx);
        const initialId = args.trim() || undefined;
        if (initialId) current.get(initialId);
        const payload = { panelId: "subagent:views", instanceId: randomUUID() };
        await showSubagentViews(
          ctx.ui,
          current,
          async ({ agentId, action }): Promise<ViewActionResult> => {
            switch (action) {
              case "open":
              case "focus":
                await current.openView(agentId);
                return { closePanel: true };
              case "close":
                await current.closeView(agentId);
                return {};
              case "stop":
                current.stop(agentId);
                return {};
              case "delete":
                await current.remove(agentId);
                return {};
            }
          },
          initialId,
          {
            onOpen: () => pi.events.emit(DOCKED_PANEL_OPENED, payload),
            onClosed: (closeStatus) =>
              pi.events.emit(DOCKED_PANEL_CLOSED, {
                ...payload,
                status: closeStatus,
              }),
          },
        );
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
    },
  });

  pi.on("session_shutdown", () => {
    if (shutdown) return shutdown;
    const current = manager;
    status?.dispose();
    status = undefined;
    context = undefined;
    hostAppendSystemPrompt = "";
    if (!current) return;
    shutdown = (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await current.close();
          break;
        } catch (error) {
          if (attempt === 2) throw error;
          await delay(100 * (attempt + 1));
        }
      }
      if (manager === current) manager = undefined;
    })().finally(() => {
      shutdown = undefined;
    });
    return shutdown;
  });
}

export interface SubagentExtensionDependencies {
  resolveExecutor?: typeof resolveExecutor;
  createManager?: typeof createSubagentManager;
}

export default function subagentExtension(
  pi: ExtensionAPI,
  dependencies: SubagentExtensionDependencies = {},
): void {
  // Workers inherit the host environment but must not become coordinators.
  if (process.env.PI_KITS_SUBAGENT_WORKER === "1") return;

  let context: ExtensionContext | undefined;
  const warnings: string[] = [];
  const warn = (message: string) => {
    if (!context) {
      warnings.push(message);
      return;
    }
    try {
      context.ui.notify(message, "warning");
    } catch {}
  };
  const resolveExec = dependencies.resolveExecutor ?? resolveExecutor;
  const executor = resolveExec(process.env, { warn });
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    for (const message of warnings.splice(0)) warn(message);
  });
  pi.on("session_shutdown", () => {
    context = undefined;
    warnings.length = 0;
  });
  registerSubagents(
    pi,
    executor,
    4,
    SUBAGENT_DEFAULT_EXTENSIONS,
    dependencies.createManager,
  );
}
