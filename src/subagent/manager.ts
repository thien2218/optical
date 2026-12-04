import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getState } from "../state.js";
import { createErrorResult } from "./helpers.js";
import { SubagentPrompts } from "./prompts.js";
import { findSubsession, listSubsessions, loadSubsessionMessages } from "./storage.js";
import { openSubsession } from "./subsession.js";
import type { Subsession, SubsessionSnapshot, SubsessionUsage } from "./types.js";

export interface SubagentEntry {
  id?: string;
  name: string;
  agent: string;
  task: string;
  status: "starting" | SubsessionSnapshot["status"];
  started: number;
  finished?: number;
  activity: string;
  activityAt: number;
  usage: SubsessionUsage;
  output: string;
  messages: AgentSession["messages"];
  revision: number;
  loaded: boolean;
  draft: string;
  scroll?: number;
  dismissed: boolean;
  prompts?: SubagentPrompts;
  run?: {
    controller: AbortController;
    subsession?: Subsession;
    settled: Promise<void>;
  };
}

export class SubagentManager {
  readonly entries: SubagentEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private restorePromise?: Promise<void>;
  private stopped = false;

  constructor(private readonly pi: ExtensionAPI) {}

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  changed() {
    for (const listener of this.listeners) listener();
  }

  restore(ctx: ExtensionContext): Promise<void> {
    this.restorePromise ??= this.loadEntries(ctx);
    return this.restorePromise;
  }

  find(reference: string) {
    return this.entries.find((entry) => entry.id === reference || entry.name === reference);
  }

  async start(
    ctx: ExtensionContext,
    params: { agent: string; task: string; id?: string; name?: string },
    signal?: AbortSignal,
  ): Promise<SubagentEntry> {
    await this.restore(ctx);
    if (this.stopped) throw new Error("Subagents are shutting down");
    signal?.throwIfAborted();
    let entry = params.id ? this.find(params.id) : undefined;
    if (entry?.run) {
      if (entry.status !== "running" && entry.status !== "starting") {
        await entry.run.settled;
        return this.start(ctx, params, signal);
      }
      if (!entry.run.subsession || entry.status === "starting")
        throw new Error(`Subagent "${entry.name}" is still starting`);
      await entry.run.subsession.steer(params.task);
      return entry;
    }
    if (!entry) {
      if (
        params.id &&
        !(await findSubsession(ctx.cwd, params.id, ctx.sessionManager.getSessionId()))
      ) {
        throw new Error(`Subsession not found: ${params.id}`);
      }
      entry = this.makeEntry(params.agent, params.name ?? params.agent);
      entry.id = params.id;
      this.entries.push(entry);
    }
    const current = entry;
    const settled = Promise.withResolvers<void>();
    const controller = new AbortController();
    current.run = { controller, settled: settled.promise };
    current.task = params.task;
    current.status = "starting";
    current.started = Date.now();
    current.finished = undefined;
    current.activity = "starting";
    current.activityAt = current.started;
    current.dismissed = false;
    current.prompts = new SubagentPrompts(() => this.changed());
    const cancelPrompts = () => current.prompts?.cancel();
    controller.signal.addEventListener("abort", cancelPrompts, { once: true });
    const abortStartup = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abortStartup, { once: true });
    this.changed();

    let streamingIndex: number | undefined;
    let subsession: Subsession | undefined;
    try {
      subsession = await openSubsession({
        ctx,
        state: getState(this.pi),
        id: current.id,
        name: current.name,
        agent: current.agent,
        signal: controller.signal,
        ui: current.prompts.bind(ctx.ui, current.name),
        onMessages: (messages) => {
          current.messages = messages;
          current.loaded = true;
          current.revision += 1;
        },
        onEvent: (event: AgentSessionEvent) => {
          if (
            event.type !== "message_start" &&
            event.type !== "message_update" &&
            event.type !== "message_end"
          )
            return;
          if (streamingIndex === undefined) {
            streamingIndex = current.messages.length;
            current.messages.push(event.message);
          } else {
            current.messages[streamingIndex] = event.message;
          }
          if (event.type === "message_end") streamingIndex = undefined;
          current.revision += 1;
          this.changed();
        },
        onSnapshot: (snapshot) => {
          current.id = snapshot.id;
          current.status = snapshot.status;
          current.usage = snapshot.usage;
          if (snapshot.activity && snapshot.activity !== current.activity) {
            current.activity = snapshot.activity;
            current.activityAt = Date.now();
          }
          this.changed();
        },
      });
      current.id = subsession.result.id ?? current.id;
      current.agent = subsession.runtime.agent;
      current.usage = subsession.result.usage;
      if (subsession.result.status === "error")
        throw new Error(subsession.result.output || "Subsession failed");
      if (signal?.aborted) controller.abort();
      controller.signal.throwIfAborted();
      current.run.subsession = subsession;
      current.status = "running";
      signal?.removeEventListener("abort", abortStartup);
    } catch (error) {
      current.status = controller.signal.aborted ? "aborted" : "error";
      current.output = error instanceof Error ? error.message : String(error);
      current.revision += 1;
      current.finished = Date.now();
      current.prompts.cancel();
      controller.signal.removeEventListener("abort", cancelPrompts);
      signal?.removeEventListener("abort", abortStartup);
      try {
        await subsession?.dispose();
      } finally {
        current.run = undefined;
        settled.resolve();
        this.changed();
      }
      throw error;
    }

    // This run owns its cancellation signal; finishing the launch tool must not abort it.
    void this.execute(current, subsession, params.task)
      .catch((error) => {
        current.status = "error";
        current.output += `\nCompletion delivery failed: ${error instanceof Error ? error.message : String(error)}`;
        current.revision += 1;
        this.changed();
      })
      .finally(() => {
        controller.signal.removeEventListener("abort", cancelPrompts);
        settled.resolve();
      });
    return current;
  }

  async load(ctx: ExtensionContext, entry: SubagentEntry) {
    if (entry.loaded || !entry.id || entry.run) return;
    const revision = entry.revision;
    const messages = await loadSubsessionMessages(
      ctx.cwd,
      entry.id,
      ctx.sessionManager.getSessionId(),
    );
    if (entry.revision !== revision || entry.run) return;
    entry.messages = messages;
    entry.loaded = true;
    entry.revision += 1;
    this.changed();
  }

  dismiss(entry: SubagentEntry) {
    if (entry.run) return;
    entry.dismissed = true;
    this.changed();
  }

  stop(entry: SubagentEntry) {
    entry.run?.controller.abort();
  }

  async shutdown() {
    this.stopped = true;
    const runs = this.entries.flatMap((entry) => (entry.run ? [entry.run] : []));
    for (const run of runs) run.controller.abort();
    await Promise.all(runs.map((run) => run.settled));
    this.listeners.clear();
  }

  private async loadEntries(ctx: ExtensionContext) {
    const stored = await listSubsessions(ctx.cwd, ctx.sessionManager.getSessionId());
    for (const [id, metadata] of stored) {
      // Other extensions also use subsessions; only named tool sessions belong in this widget.
      if (!metadata.name) continue;
      const entry = this.makeEntry(metadata.agent, metadata.name);
      entry.id = id;
      entry.status = metadata.status ?? "done";
      entry.finished = entry.started;
      entry.task = metadata.title;
      entry.usage = metadata.usage;
      this.entries.push(entry);
    }
    this.changed();
  }

  private makeEntry(agent: string, requested: string): SubagentEntry {
    const base = requested.trim() || agent;
    let name = base;
    let suffix = 2;
    while (this.find(name)) name = `${base}-${suffix++}`;
    const now = Date.now();
    return {
      name,
      agent,
      task: "",
      status: "starting",
      started: now,
      activity: "starting",
      activityAt: now,
      usage: createErrorResult("").usage,
      output: "",
      messages: [],
      revision: 0,
      loaded: false,
      draft: "",
      dismissed: false,
    };
  }

  private async execute(entry: SubagentEntry, subsession: Subsession, task: string) {
    try {
      await subsession.exec(task, entry.run!.controller.signal);
      entry.status = subsession.result.status;
      entry.output = subsession.result.output;
      entry.usage = subsession.result.usage;
    } catch (error) {
      entry.status = "error";
      entry.output = error instanceof Error ? error.message : String(error);
    } finally {
      entry.prompts?.cancel();
      try {
        await subsession.dispose();
      } catch (error) {
        entry.status = "error";
        entry.output += `\n${error instanceof Error ? error.message : String(error)}`;
      }
      entry.run = undefined;
      entry.finished = Date.now();
      entry.revision += 1;
      this.changed();
    }
    if (this.stopped) return;
    this.pi.sendMessage(
      {
        customType: "subagent_result",
        content: `Subagent ${entry.name} (${entry.id}) ${entry.status}.\n\n${entry.output}\n\nFollow up with subagent using id: "${entry.id}".`,
        display: true,
        details: { id: entry.id, name: entry.name, status: entry.status, usage: entry.usage },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }
}
