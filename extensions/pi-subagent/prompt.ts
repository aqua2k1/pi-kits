import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SUBAGENT_PROMPT_SECTION = "subagent";

export const SUBAGENT_GUIDANCE_PATH = fileURLToPath(
  new URL("./prompts/guidance.md", import.meta.url),
);

/** Read the built-in subagent guidance markdown; returns undefined when missing or blank. */
export function loadSubagentGuidance(
  path = SUBAGENT_GUIDANCE_PATH,
): string | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    return text || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Pure helper: write subagent guidance into Pi's structured system prompt sections when non-empty. */
export function applySubagentPrompt(
  sections: Record<string, string>,
  guidance: string | undefined,
): void {
  const text = guidance?.trim();
  if (!text) return;
  sections[SUBAGENT_PROMPT_SECTION] = text;
}
