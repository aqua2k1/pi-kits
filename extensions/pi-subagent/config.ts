import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultPackageManager,
  getAgentDir,
  parseFrontmatter,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

export const SUBAGENT_DEFAULT_EXTENSIONS = [
  "builtin:codemode",
  "builtin:tool-search",
] as const;

export const BUILTIN_AGENTS_DIR = fileURLToPath(
  new URL("./agents", import.meta.url),
);

const MAX_FILE_BYTES = 64 * 1024;

const Nullable = <T extends TSchema>(schema: T, description: string) =>
  Type.With(Type.Union([schema, Type.Null()]), { description });

const NonEmptyString = Nullable(
  Type.String({ pattern: "\\S" }),
  "must be a non-empty string",
);
const BooleanField = Nullable(Type.Boolean(), "must be a boolean");
const ToolListField = Nullable(
  Type.Union([Type.String(), Type.Array(Type.String())]),
  "must be a CSV string or string array",
);
const PromptModeField = Nullable(
  Type.Union([Type.Literal("replace"), Type.Literal("append")]),
  "must be replace or append",
);
const ExtensionSourceString = Type.String({
  minLength: 1,
  pattern: "^(?=.*\\S)[^\\x00-\\x1f\\x7f]+$",
});
const WorkerExtensionSourceSchema = Type.Union([
  ExtensionSourceString,
  Type.Object(
    {
      source: ExtensionSourceString,
      extensions: Type.Array(ExtensionSourceString, { uniqueItems: true }),
    },
    { additionalProperties: true },
  ),
]);
type WorkerExtensionSource = Static<typeof WorkerExtensionSourceSchema>;
const ExtensionsField = Nullable(
  Type.Array(WorkerExtensionSourceSchema, { uniqueItems: true }),
  "must be a valid extension source list",
);

const AgentFrontmatterSchema = Type.Object(
  {
    description: Type.Optional(NonEmptyString),
    display_name: Type.Optional(NonEmptyString),
    model: Type.Optional(NonEmptyString),
    thinking: Type.Optional(NonEmptyString),
    enabled: Type.Optional(BooleanField),
    run_in_background: Type.Optional(BooleanField),
    prompt_mode: Type.Optional(PromptModeField),
    inherit_context: Type.Optional(BooleanField),
    tools: Type.Optional(ToolListField),
    disallowed_tools: Type.Optional(ToolListField),
    extensions: Type.Optional(ExtensionsField),
  },
  { additionalProperties: false },
);

type FrontmatterFields = Static<typeof AgentFrontmatterSchema>;
type FrontmatterKey = keyof FrontmatterFields;

type AgentScope = "builtin" | "global" | "project";

interface AgentFields {
  description: string;
  displayName: string;
  model: string;
  thinking: string;
  enabled: boolean;
  runInBackground: boolean;
  promptMode: "replace" | "append";
  inheritContext: boolean;
  tools: string[];
  disallowedTools: string[];
  extensions: WorkerExtensionSource[];
  systemPrompt: string;
}

type FrontmatterFieldKey = Exclude<keyof AgentFields, "systemPrompt">;

/** Three-state patch value: undefined inherits, null clears, T overrides. */
type PatchValue<T> = T | null | undefined;

type AgentPatch = {
  readonly [K in keyof AgentFields]?: PatchValue<AgentFields[K]>;
};

interface AgentLayer {
  readonly name: string;
  readonly source: AgentScope;
  readonly sourcePath: string;
  readonly patch: AgentPatch;
}

type AgentDefinition = Partial<AgentFields> & {
  name: string;
  description: string;
  systemPrompt: string;
  enabled: boolean;
  promptMode: "replace" | "append";
  inheritContext: boolean;
  source: AgentScope;
  sourcePath: string;
  sourcePaths: string[];
};

export interface AgentCfg {
  name: string;
  description: string;
  displayName?: string;
  model?: string;
  thinking?: string;
  enabled: boolean;
  runInBackground?: boolean;
  promptMode: "replace" | "append";
  inheritContext: boolean;
  tools?: string[];
  disallowedTools?: string[];
  extensions: string[];
  systemPrompt: string;
  source: AgentScope;
  sourcePath: string;
  sourcePaths: string[];
}

function parseToolNames(
  value: string | string[],
  field: string,
  fail: (reason: string) => never,
): string[] {
  const items =
    typeof value === "string"
      ? value.trim() === "none"
        ? []
        : value.split(",")
      : value;
  const names = items.map((item) => item.trim()).filter(Boolean);
  if (names.some((name) => /[,\p{Cc}]/u.test(name))) {
    fail(`${field} contains an invalid tool name`);
  }
  return [...new Set(names)];
}

function normalizeExtensions(
  entries: readonly WorkerExtensionSource[],
): WorkerExtensionSource[] {
  return entries.map((entry) =>
    typeof entry === "string"
      ? entry.trim()
      : {
          source: entry.source.trim(),
          extensions: entry.extensions.map((ext) => ext.trim()),
        },
  );
}

interface AnyFieldSpec {
  readonly key: FrontmatterFieldKey;
  readonly from: FrontmatterKey;
  readonly normalize: (
    value: unknown,
    fail: (reason: string) => never,
  ) => unknown;
}

function fieldSpec<K extends FrontmatterFieldKey, F extends FrontmatterKey>(
  key: K,
  from: F,
  normalize: (
    value: NonNullable<FrontmatterFields[F]>,
    fail: (reason: string) => never,
  ) => AgentFields[K],
): AnyFieldSpec {
  return {
    key,
    from,
    normalize: (value, fail) =>
      normalize(value as NonNullable<FrontmatterFields[F]>, fail),
  };
}

const trim = (value: string) => value.trim();
const identity = <T>(value: T) => value;

const FIELD_SPECS: readonly AnyFieldSpec[] = [
  fieldSpec("description", "description", trim),
  fieldSpec("displayName", "display_name", trim),
  fieldSpec("model", "model", trim),
  fieldSpec("thinking", "thinking", trim),
  fieldSpec("enabled", "enabled", identity),
  fieldSpec("runInBackground", "run_in_background", identity),
  fieldSpec("promptMode", "prompt_mode", identity),
  fieldSpec("inheritContext", "inherit_context", identity),
  fieldSpec("tools", "tools", (value, fail) =>
    parseToolNames(value, "tools", fail),
  ),
  fieldSpec("disallowedTools", "disallowed_tools", (value, fail) =>
    parseToolNames(value, "disallowed_tools", fail),
  ),
  fieldSpec("extensions", "extensions", normalizeExtensions),
];

const PATCH_KEYS: readonly (keyof AgentFields)[] = [
  ...FIELD_SPECS.map((spec) => spec.key),
  "systemPrompt",
];

function combineValue<T>(
  base: PatchValue<T>,
  next: PatchValue<T>,
): PatchValue<T> {
  return next === undefined ? base : next;
}

/** Associative patch composition: undefined inherits, null clears, value overrides. */
export function composePatch(base: AgentPatch, next: AgentPatch): AgentPatch {
  const entries = PATCH_KEYS.flatMap((key) => {
    const merged = combineValue(base[key], next[key]);
    return merged === undefined ? [] : [[key, merged] as const];
  });
  return Object.fromEntries(entries) as AgentPatch;
}

/** Parse a single agent markdown layer into a mergeable patch (without cross-layer checks). */
export function parseAgentLayer(
  text: string,
  sourcePath: string,
  source: AgentScope,
): AgentLayer {
  function fail(reason: string): never {
    throw new Error(`Invalid agent ${sourcePath}: ${reason}`);
  }
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) fail("file exceeds 64 KiB");
  const normalized = text.replace(/^\uFEFF/u, "").replace(/\r\n?/g, "\n");
  if (
    /^---(?:\n|$)/.test(normalized) &&
    normalized.indexOf("\n---", 3) === -1
  ) {
    fail("unterminated YAML frontmatter");
  }
  const name = basename(sourcePath, ".md");
  if (!name.trim() || /\p{Cc}/u.test(name)) fail("invalid filename");
  let parsed: ReturnType<typeof parseFrontmatter>;
  try {
    parsed = parseFrontmatter(text);
  } catch {
    fail("invalid YAML frontmatter");
  }
  const { frontmatter: rawFields, body } = parsed;
  if (!rawFields || typeof rawFields !== "object" || Array.isArray(rawFields)) {
    fail("YAML frontmatter must be an object");
  }
  const fields: Record<string, unknown> = {
    ...rawFields,
    ...(typeof rawFields.prompt_mode === "string"
      ? { prompt_mode: rawFields.prompt_mode.trim() }
      : {}),
  };
  if (!Value.Check(AgentFrontmatterSchema, fields)) {
    const error = Value.Errors(AgentFrontmatterSchema, fields)[0];
    const field = error?.instancePath.split("/")[1] as
      | keyof typeof AgentFrontmatterSchema.properties
      | undefined;
    if (!field) fail("YAML frontmatter must be an object");
    if (!Object.hasOwn(AgentFrontmatterSchema.properties, field)) {
      fail(`unknown frontmatter field: ${field}`);
    }
    if (
      (field === "tools" || field === "disallowed_tools") &&
      Array.isArray(fields[field])
    ) {
      fail(`${field} must contain tool names`);
    }
    const description = AgentFrontmatterSchema.properties[field]?.description;
    fail(`${field} ${description ?? "does not match the schema"}`);
  }
  const systemPrompt = body.trim();
  const patchEntries: Array<readonly [keyof AgentFields, unknown]> = [
    ...FIELD_SPECS.flatMap((spec) => {
      const raw = fields[spec.from];
      if (raw === undefined) return [];
      const value = raw === null ? null : spec.normalize(raw, fail);
      return [[spec.key, value] as const];
    }),
    ...(systemPrompt ? ([["systemPrompt", systemPrompt]] as const) : []),
  ];
  return {
    name,
    source,
    sourcePath,
    patch: Object.fromEntries(patchEntries) as AgentPatch,
  };
}

/** Strip null resets, apply defaults, and validate cross-layer invariants. */
export function finalizeAgent(
  merged: AgentPatch,
  meta: {
    readonly name: string;
    readonly source: AgentScope;
    readonly sourcePath: string;
    readonly sourcePaths: readonly string[];
  },
): AgentDefinition {
  const resolved = Object.fromEntries(
    PATCH_KEYS.flatMap((key) => {
      const value = merged[key];
      return value === undefined || value === null
        ? []
        : [[key, value] as const];
    }),
  ) as Partial<AgentFields>;
  const systemPrompt = resolved.systemPrompt ?? "";
  const promptMode = resolved.promptMode ?? "replace";
  if (promptMode === "replace" && !systemPrompt) {
    throw new Error(
      `Invalid agent ${meta.sourcePath}: replace prompt_mode requires a non-empty agent body`,
    );
  }
  return {
    ...resolved,
    name: meta.name,
    description: resolved.description ?? meta.name,
    systemPrompt,
    enabled: resolved.enabled ?? true,
    promptMode,
    inheritContext: resolved.inheritContext ?? false,
    source: meta.source,
    sourcePath: meta.sourcePath,
    sourcePaths: [...meta.sourcePaths],
  };
}

/** Merge ordered agent layers (lowest to highest priority) into a finalized definition. */
export function mergeAgentLayers(
  layers: readonly AgentLayer[],
): AgentDefinition {
  if (!layers.length) {
    throw new Error("Cannot merge empty agent layer list");
  }
  const merged = layers
    .map((layer) => layer.patch)
    .reduce<AgentPatch>(composePatch, {});
  const top = layers[layers.length - 1];
  return finalizeAgent(merged, {
    name: top.name,
    source: top.source,
    sourcePath: top.sourcePath,
    sourcePaths: layers.map((layer) => layer.sourcePath),
  });
}

/** Parse a standalone markdown agent definition with flattened frontmatter settings. */
export function parseAgentDefinition(
  text: string,
  sourcePath: string,
  source: AgentScope,
): AgentDefinition {
  return mergeAgentLayers([parseAgentLayer(text, sourcePath, source)]);
}

function discoverLayerRefs(
  sources: readonly { readonly dir: string; readonly source: AgentScope }[],
): Map<string, Array<{ readonly path: string; readonly source: AgentScope }>> {
  const grouped = new Map<
    string,
    Array<{ readonly path: string; readonly source: AgentScope }>
  >();
  for (const { dir, source } of sources) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`Cannot read agent directory ${dir}`);
    }
    const seen = new Set<string>();
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (
        !entry.name.endsWith(".md") ||
        (!entry.isFile() && !entry.isSymbolicLink())
      ) {
        continue;
      }
      const key = basename(entry.name, ".md").toLowerCase();
      if (seen.has(key)) {
        throw new Error(`Duplicate agent name in ${dir}: ${entry.name}`);
      }
      seen.add(key);
      const list = grouped.get(key) ?? [];
      list.push({ path: join(dir, entry.name), source });
      grouped.set(key, list);
    }
  }
  return grouped;
}

function readAgentFile(path: string): string {
  try {
    const info = statSync(path);
    if (!info.isFile()) {
      throw new Error(`Agent path is not a regular file: ${path}`);
    }
    if (info.size > MAX_FILE_BYTES) {
      throw new Error(`Agent file exceeds 64 KiB: ${path}`);
    }
    return readFileSync(path, "utf8");
  } catch (cause) {
    if (
      cause instanceof Error &&
      (cause.message.includes("exceeds 64 KiB") ||
        cause.message.includes("not a regular file"))
    ) {
      throw cause;
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot read agent file ${path}: ${detail}`, { cause });
  }
}

/** Read afresh per invocation. Layers merge in priority order: project > global > builtin. */
export function loadAgentDefinitions(
  cwd: string,
  agentDir = getAgentDir(),
  builtinDir = BUILTIN_AGENTS_DIR,
): Map<string, AgentDefinition> {
  const refsByKey = discoverLayerRefs([
    { dir: builtinDir, source: "builtin" },
    { dir: join(agentDir, "agents"), source: "global" },
    { dir: join(cwd, ".pi", "agent", "agents"), source: "project" },
  ]);
  return new Map(
    [...refsByKey.entries()].map(([key, refs]) => [
      key,
      mergeAgentLayers(
        refs.map(({ path, source }) =>
          parseAgentLayer(readAgentFile(path), path, source),
        ),
      ),
    ]),
  );
}

export function resolveAgentDefinition(
  cwd: string,
  name: string,
  agentDir = getAgentDir(),
  builtinDir = BUILTIN_AGENTS_DIR,
): AgentDefinition {
  const definitions = loadAgentDefinitions(cwd, agentDir, builtinDir);
  const agent = definitions.get(name.toLowerCase());
  if (!agent) {
    const available = [...definitions.values()]
      .filter((entry) => entry.enabled)
      .map((entry) => entry.name);
    const suffix = available.length
      ? ` Available agents: ${available.join(", ")}.`
      : " No configured agents found.";
    throw new Error(`Unknown subagent type: ${name}.${suffix}`);
  }
  if (!agent.enabled) {
    throw new Error(`Subagent type is disabled: ${agent.name}`);
  }
  return agent;
}

export const BASE_AGENT_PARAMETER_DESCRIPTION =
  "Agent profile name; required when starting a new session (omit when steering or resuming by id).";

/** Summarize enabled agents for dynamic tool descriptions via prepareLoadout. */
export function formatAvailableAgents(
  cwd: string,
  agentDir = getAgentDir(),
  builtinDir = BUILTIN_AGENTS_DIR,
): string {
  try {
    const enabled = [
      ...loadAgentDefinitions(cwd, agentDir, builtinDir).values(),
    ].filter((agent) => agent.enabled);
    if (!enabled.length) return "";
    return ` Configured agents: ${enabled.map((agent) => `${agent.name} (${agent.description})`).join(", ")}.`;
  } catch {
    return "";
  }
}

export function formatAgentParameterDescription(
  cwd: string,
  agentDir = getAgentDir(),
  builtinDir = BUILTIN_AGENTS_DIR,
): string {
  return `${BASE_AGENT_PARAMETER_DESCRIPTION}${formatAvailableAgents(cwd, agentDir, builtinDir)}`;
}

type ResolvedExtensions = Awaited<
  ReturnType<DefaultPackageManager["resolveExtensionSources"]>
>["extensions"];

function readPackageResources(
  root: string,
): Record<string, unknown> | undefined {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  const resources =
    manifest && typeof manifest === "object" && "extensionResources" in manifest
      ? manifest.extensionResources
      : undefined;
  if (!resources || typeof resources !== "object" || Array.isArray(resources)) {
    return undefined;
  }
  return resources as Record<string, unknown>;
}

function namedResources(
  source: string,
  names: readonly string[],
  extensions: ResolvedExtensions,
): string[] {
  const roots = new Set(
    extensions.map((entry) => entry.metadata.packageRoot).filter(Boolean),
  );
  const root = roots.size === 1 ? [...roots][0] : undefined;
  if (!root)
    throw new Error(`Named extension resources require a package: ${source}`);
  const resources = readPackageResources(root);
  if (!resources) {
    throw new Error(`Package has no extensionResources declaration: ${source}`);
  }
  const approved = new Set(extensions.map((entry) => entry.path));
  const paths: string[] = [];
  for (const rawName of names) {
    const name = rawName.trim();
    if (!Object.hasOwn(resources, name))
      throw new Error(`Unknown extension resource ${name} in ${source}`);
    const value = resources[name];
    const entries = typeof value === "string" ? [value] : value;
    if (!Array.isArray(entries) || !entries.length)
      throw new Error(`Invalid extension resource ${name} in ${source}`);
    for (const entry of entries) {
      if (typeof entry !== "string" || !entry.trim() || isAbsolute(entry))
        throw new Error(
          `Invalid extension resource path for ${name} in ${source}`,
        );
      const path = resolve(root, entry);
      const within = relative(root, path);
      if (
        within === ".." ||
        within.startsWith(`..${sep}`) ||
        isAbsolute(within) ||
        !approved.has(path)
      ) {
        throw new Error(
          `Extension resource ${name} is outside the enabled Pi manifest: ${source}`,
        );
      }
      paths.push(path);
    }
  }
  return paths;
}

const isBareResourceName = (value: string): boolean => /^[^/\\:]+$/.test(value);

async function resolveInstalledResource(
  name: string,
  getInstalled: () => Promise<Map<string, ResolvedExtensions>>,
): Promise<string[] | undefined> {
  const byRoot = await getInstalled();
  const matches: Array<{ root: string; extensions: ResolvedExtensions }> = [];
  for (const [root, extensions] of byRoot) {
    const resources = readPackageResources(root);
    if (resources && Object.hasOwn(resources, name)) {
      matches.push({ root, extensions });
    }
  }
  if (!matches.length) return undefined;
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous extension resource ${name} found in multiple packages; specify { source, extensions } explicitly.`,
    );
  }
  return namedResources(matches[0].root, [name], matches[0].extensions);
}

/** Pi resolves sources; packages declare logical names. No kit-specific aliases or prefix rules. */
export async function resolveWorkerExtensions(
  sources: readonly WorkerExtensionSource[],
  cwd = getAgentDir(),
  agentDir = getAgentDir(),
): Promise<string[]> {
  if (!sources.length) return [];
  const packages = new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir),
  });
  const cache = new Map<string, ResolvedExtensions>();
  let installedByRoot: Promise<Map<string, ResolvedExtensions>> | undefined;
  const getInstalled = () => {
    installedByRoot ??= packages.resolve().then((resolved) => {
      const grouped = new Map<string, ResolvedExtensions>();
      for (const ext of resolved.extensions) {
        if (!ext.enabled || !ext.metadata.packageRoot) continue;
        const list = grouped.get(ext.metadata.packageRoot) ?? [];
        list.push(ext);
        grouped.set(ext.metadata.packageRoot, list);
      }
      return grouped;
    });
    return installedByRoot;
  };
  const paths = new Set<string>();
  for (const selection of sources) {
    if (typeof selection !== "string" && !selection.extensions.length) continue;
    const source = (
      typeof selection === "string" ? selection : selection.source
    ).trim();
    if (typeof selection === "string" && isBareResourceName(source)) {
      const installed = await resolveInstalledResource(source, getInstalled);
      if (installed) {
        for (const path of installed) paths.add(path);
        continue;
      }
    }
    let extensions = cache.get(source);
    if (!extensions) {
      const resolved = await packages.resolveExtensionSources([source]);
      extensions = resolved.extensions.filter((extension) => extension.enabled);
      if (!extensions.length)
        throw new Error(
          `Extension source resolves to no enabled extensions: ${source}`,
        );
      cache.set(source, extensions);
    }
    const selected =
      typeof selection === "string"
        ? extensions.map((entry) => entry.path)
        : namedResources(source, selection.extensions, extensions);
    for (const path of selected) paths.add(path);
  }
  return [...paths];
}

/** Resolve an agent profile together with host fallback model/thinking and concrete extension paths. */
export async function resolveAgentCfg(
  cwd: string,
  name: string,
  defaults: {
    readonly model?: string;
    readonly thinking?: string;
    readonly extensionAllowlist?: readonly WorkerExtensionSource[];
  } = {},
  agentDir = getAgentDir(),
  builtinDir = BUILTIN_AGENTS_DIR,
): Promise<AgentCfg> {
  const agent = resolveAgentDefinition(cwd, name, agentDir, builtinDir);
  const extensions = await resolveWorkerExtensions(
    agent.extensions ??
      defaults.extensionAllowlist ??
      SUBAGENT_DEFAULT_EXTENSIONS,
    cwd,
    agentDir,
  );
  const model = agent.model ?? defaults.model;
  const thinking = agent.thinking ?? defaults.thinking;
  return {
    ...agent,
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    extensions,
  };
}
