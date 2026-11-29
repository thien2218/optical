import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readdir, unlink, readFile, writeFile } from "node:fs/promises";
import path, { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMissingFileError, readJson, writeJson, getPiPath } from "../utils.js";
import type { AgentMeta, Agent, AgentProfile, SettingsSchema } from "./types.js";
import { selectTools } from "./helpers.js";
import {
  DEFAULT_AGENT,
  parseAgentConfig,
  serializeAgentConfig,
  validateAgentMeta,
  validateAgentName,
} from "./config.js";

const BUILT_IN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "built-in");
const SUBAGENT_PROMPT = `Use specialized subagent proactively for bounded work that would consume substantial context: broad code exploration, planning, diff review, documentation, tests, logs, etc.
Subagents cannot see parent conversation. Include all needed background in the task.
Start every \`scout\` task with "Depth: quick", "Depth: standard", or "Depth: deep". Use standard by default; use deep only when cross-component uncertainty requires it.
Before delegating, split task into immediate local work and independent side work. Keep tiny tasks and tightly coupled next actions local when handoff costs more than doing work.
Include outcome, exact scope or write ownership, known paths and symbols, relevant evidence, constraints, expected output, and done condition.
Emit independent calls in same assistant message so they run concurrently. Parallel writes must own disjoint files; otherwise sequence them.
Do not repeat delegated research or edits. Continue non-overlapping work, then integrate returned result. Recheck only missing, conflicting, or safety-critical evidence.
Subagent doesn't own sequencing, cross-task decisions, integration, final verification, and user response.

Available subagents (pick by description):`;

async function getAgentFiles(cwd: string, name?: string): Promise<string[]> {
  const seen = new Set<string>();
  const dirs = [getPiPath("agents", cwd), getPiPath("agents"), BUILT_IN_DIR];
  const files: string[] = [];

  for (const dir of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      files.push(
        ...entries
          .filter((entry) => {
            if (
              !entry.isFile() ||
              !entry.name.endsWith(".md") ||
              (name && entry.name !== `${name}.md`)
            ) {
              return false;
            }
            if (seen.has(entry.name)) return false;
            seen.add(entry.name);
            return true;
          })
          .map((entry) => join(dir, entry.name)),
      );
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
  }

  return files;
}

export async function loadAgentProfiles(cwd: string, name?: string): Promise<AgentProfile[]> {
  const profiles: AgentProfile[] = [];
  const files = await getAgentFiles(cwd, name);
  const settings = await readJson<SettingsSchema>(getPiPath("settings"), {});

  for (const filePath of files) {
    const profile = {
      name: path.basename(filePath, ".md"),
      filePath,
      scope: isBuiltIn(filePath)
        ? ("built-in" as const)
        : dirname(filePath) === getPiPath("agents", cwd)
          ? ("local" as const)
          : ("global" as const),
    };

    try {
      const agent = parseAgentConfig(await readFile(filePath, "utf8"), filePath);
      if (isBuiltIn(filePath)) {
        agent.meta = { ...agent.meta, ...settings.agent?.meta?.[agent.name] };
        validateAgentMeta(agent.meta);
      }
      profiles.push({ ...profile, agent });
    } catch (error) {
      profiles.push({ ...profile, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return profiles;
}

export async function loadAgents(cwd: string, name?: string): Promise<[Agent, ...Agent[]]> {
  const profiles = await loadAgentProfiles(cwd, name);
  const invalid = profiles.find((profile) => profile.error !== undefined);
  if (name && invalid) throw new Error(`Invalid agent "${name}": ${invalid.error}`);
  const agents = profiles.flatMap((profile) => (profile.agent ? [profile.agent] : []));
  if (agents.length === 0) {
    throw new Error("Invalid agent name or files unreachable. Please try again.");
  }
  return agents as [Agent, ...Agent[]];
}

export async function loadSubagentPrompt(cwd: string): Promise<string> {
  const list = (await loadAgents(cwd))
    .filter(({ name, meta }) => name !== DEFAULT_AGENT && !meta.hidden)
    .map((agent) => `- ${agent.name}: ${agent.meta.description}`)
    .join("\n");
  return `${SUBAGENT_PROMPT}\n${list}`;
}

export async function createAgentFile(base: string, name: string): Promise<string> {
  validateAgentName(name);
  const filePath = join(getPiPath("agents", base), `${name}.md`);
  try {
    await writeFile(
      filePath,
      `---\ndescription: Describe what \`${name}\` agent does\n---\n\nWrite \`${name}\` agent's system prompt here`,
      { encoding: "utf8", flag: "wx" },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Agent "${name}" already exists in selected scope.`);
    }
    throw error;
  }
  return filePath;
}

export async function writeAgentMeta(agent: Agent, meta: AgentMeta) {
  validateAgentMeta(meta);
  if (isBuiltIn(agent.filePath)) {
    const settingsPath = getPiPath("settings");
    let settings: SettingsSchema;
    try {
      settings = JSON.parse(await readFile(settingsPath, "utf8")) as SettingsSchema;
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
      settings = {};
    }

    const { description, ...stored } = meta;
    settings.agent = {
      ...settings.agent,
      meta: { ...settings.agent?.meta, [agent.name]: stored },
    };
    await writeJson(settingsPath, settings);
    return;
  }

  const content = await readFile(agent.filePath, "utf8");
  await writeFile(agent.filePath, serializeAgentConfig(content, meta, agent.filePath), "utf8");
}

export async function deleteAgentFile(filePath: string) {
  if (isBuiltIn(filePath)) throw new Error("Built-in agent cannot be deleted.");
  await unlink(filePath);
}

export function isBuiltIn(filePath: string): boolean {
  return filePath.startsWith(BUILT_IN_DIR);
}

export async function loadMainAgent(pi: ExtensionAPI, ctx: ExtensionContext) {
  const selected = ctx.sessionManager
    .getEntries()
    .find((entry) => entry.type === "custom" && entry.customType === "agent");
  const name = selected?.type === "custom" ? (selected.data as string) : DEFAULT_AGENT;
  const profiles = await loadAgentProfiles(ctx.cwd);
  const profile = profiles.find((profile) => profile.name === name);
  if (!profile) throw new Error("Invalid agent name.");
  if (!profile.agent) throw new Error(`Invalid agent "${name}": ${profile.error}`);

  const { meta } = profile.agent;
  if (meta.model) {
    const existing = ctx.modelRegistry.find(
      meta.model.slice(0, meta.model.indexOf("/")),
      meta.model.slice(meta.model.indexOf("/") + 1),
    );

    if (existing) {
      const ok = await pi.setModel(existing);
      if (!ok) ctx.ui.notify("Agent model unavailable", "warning");
    } else {
      ctx.ui.notify(`Unknown model "${meta.model}" in agent config`, "warning");
    }
  }
  if (meta.thinking_level) {
    pi.setThinkingLevel(meta.thinking_level);
  }
  // After the agent's model is applied, since the model decides patch or edit/write.
  pi.setActiveTools(selectTools(meta.tools ?? pi.getActiveTools(), ctx.model?.id));

  return profile.agent;
}
