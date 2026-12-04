import { SessionManager, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { loadAgents } from "../agent/storage.js";
import { getPiPath, readJson, writeJson } from "../utils.js";
import type { StoredSubsessions, RuntimeConfig, Subsession } from "./types.js";
import { unlink } from "node:fs/promises";

const MARKDOWN_HEADING_PATTERN = /^\s*#\s+(.+?)\s*$/m;

function extractSubsessionTitle(output: string): string | undefined {
  const headingMatch = output.match(MARKDOWN_HEADING_PATTERN);
  if (!headingMatch) return;

  const headingText = headingMatch[1]?.trim();
  if (!headingText) return;

  const separatorIdx = headingText.indexOf(":");
  const title = separatorIdx >= 0 ? headingText.slice(separatorIdx + 1).trim() : headingText;
  if (!title) return;

  return title;
}

export async function findSubsessionFile(cwd: string, id: string) {
  const dir = getPiPath("subsessionsDir", cwd);
  const sessions = await SessionManager.list(cwd, dir);
  const session = sessions.find((item) => item.id === id);
  if (session) return { path: session.path, dir };
}

async function loadStore(cwd: string) {
  return readJson<StoredSubsessions>(getPiPath("subsessions", cwd), {});
}

export async function listSubsessions(cwd: string, pid: string) {
  const store = await loadStore(cwd);
  return Object.entries(store).filter(([, session]) => session.pid === pid);
}

export async function loadSubsessionMessages(cwd: string, id: string, pid: string) {
  if (!(await findSubsession(cwd, id, pid))) throw new Error(`Subsession not found: ${id}`);
  const file = await findSubsessionFile(cwd, id);
  if (!file) throw new Error(`Subsession transcript not found: ${id}`);
  return SessionManager.open(file.path, file.dir, cwd)
    .getBranch()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

export async function findSubsession(cwd: string, id?: string, pid?: string) {
  if (!id) return null;
  const subsessions = await loadStore(cwd);
  const found = subsessions[id];
  if (!found || (pid && found.pid !== pid)) return null;
  return found;
}

export async function saveSubsession(cwd: string, subsession: Subsession) {
  if (!subsession.result.id) return;
  if (subsession.result.status === "done") {
    subsession.title = extractSubsessionTitle(subsession.result.output) ?? "Untitled";
  }

  const id = subsession.result.id;
  const storePath = getPiPath("subsessions", cwd);
  await withFileMutationQueue(storePath, async () => {
    const subsessions = await loadStore(cwd);
    subsessions[id] = {
      agent: subsession.runtime.agent,
      pid: subsession.pid,
      title: subsession.title,
      usage: subsession.result.usage,
      ...(subsession.name ? { name: subsession.name, status: subsession.result.status } : {}),
    };
    await writeJson(storePath, subsessions);
  });
}

export async function loadSubsessionOutput(cwd: string, id: string): Promise<string> {
  try {
    const file = await findSubsessionFile(cwd, id);
    if (!file) return "";

    const sessionManager = SessionManager.open(file.path, file.dir, cwd);
    const branchEntries = sessionManager.getBranch();

    for (let entryIndex = branchEntries.length - 1; entryIndex >= 0; entryIndex -= 1) {
      const branchEntry = branchEntries[entryIndex];
      if (!branchEntry || branchEntry.type !== "message") continue;

      const message = branchEntry.message;
      if (message.role !== "assistant") continue;

      for (let idx = message.content.length - 1; idx >= 0; idx -= 1) {
        const contentPart = message.content[idx] as { type?: unknown; text?: unknown };
        if (contentPart.type === "text" && typeof contentPart.text === "string") {
          return contentPart.text;
        }
      }
    }
    return "";
  } catch {
    return "";
  }
}

export async function terminateSubsession(cwd: string, id: string) {
  const storePath = getPiPath("subsessions", cwd);
  await withFileMutationQueue(storePath, async () => {
    const subsessions = await loadStore(cwd);
    delete subsessions[id];
    await writeJson(storePath, subsessions);

    const file = await findSubsessionFile(cwd, id);
    if (!file) return;
    await unlink(file.path);
  });
}

export async function resolveRuntime(cwd: string, agent: string): Promise<RuntimeConfig> {
  const [cfg] = await loadAgents(cwd, agent);
  return { agent, meta: cfg.meta, systemPrompt: cfg.body };
}
