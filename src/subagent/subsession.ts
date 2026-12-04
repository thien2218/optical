import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createErrorResult, formatToolUse, getLastAssistantOutput } from "./helpers.js";
import {
  findSubsession,
  loadSubsessionMessages,
  loadSubsessionOutput,
  resolveRuntime,
  saveSubsession,
} from "./storage.js";
import type {
  CreateSubsessionParams,
  ExecuteTurnRequest,
  Subsession,
  SubsessionRequest,
  SubsessionResult,
  SubsessionSnapshot,
  SubsessionUsage,
} from "./types.js";
import { createSdkSession } from "./sdk.js";

function accumulateUsage(event: AgentSessionEvent, totals: SubsessionUsage): void {
  let usage: Usage | undefined;
  if (event.type === "compaction_end") {
    usage = event.result?.usage;
  } else if (
    event.type === "message_end" &&
    (event.message.role === "assistant" || event.message.role === "toolResult")
  ) {
    usage = event.message.usage;
    if (event.message.role === "assistant") {
      totals.input += usage?.input ?? 0;
      totals.output += usage?.output ?? 0;
    }
  }

  if (usage) {
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
      totals.cost[field] += usage.cost[field];
    }
  }
}

async function executeTurn(request: ExecuteTurnRequest): Promise<SubsessionResult> {
  const snapshot: SubsessionSnapshot = {
    id: request.session.sessionId,
    status: "running",
    toolsUsed: [],
    usage: request.usage,
  };
  const toolCounts: Record<string, number> = {};
  let aborted = false;
  let errorMessage = "";
  let lastMessage = "";
  let stoppedWithError = false;

  request.onSnapshot?.(snapshot);
  const unsubscribe = request.session.subscribe((event) => {
    request.onEvent?.(event);
    if (event.type === "tool_execution_start") {
      snapshot.activity = event.toolName;
      request.onSnapshot(snapshot);
    } else if (event.type === "tool_execution_end" || event.type === "turn_start") {
      snapshot.activity = "thinking";
      request.onSnapshot(snapshot);
    }
    accumulateUsage(event, snapshot.usage);
    if (event.type !== "message_end" || event.message.role !== "assistant") return;

    const message = event.message;
    snapshot.contextUsage = request.session.getContextUsage();

    if (message.stopReason === "aborted") {
      aborted = true;
    } else if (message.stopReason === "error") {
      stoppedWithError = true;
      errorMessage ||= message.errorMessage || "Subsession failed";
    }

    for (const contentPart of message.content) {
      if (contentPart.type === "text") {
        lastMessage = contentPart.text;
        continue;
      }
      if (contentPart.type !== "toolCall") continue;

      const toolCount = (toolCounts[contentPart.name] ?? 0) + 1;
      toolCounts[contentPart.name] = toolCount;
      snapshot.usage.toolCalls += 1;
      snapshot.toolsUsed.push(formatToolUse(contentPart.name, contentPart.arguments));
    }

    request.onSnapshot?.(snapshot);
  });

  const abortTurn = () => {
    aborted = true;
    void request.session.abort().catch(() => undefined);
  };

  try {
    if (request.signal?.aborted) {
      abortTurn();
    } else {
      request.signal?.addEventListener("abort", abortTurn, { once: true });
      await request.session.prompt(request.input);
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    request.signal?.removeEventListener("abort", abortTurn);
    unsubscribe();
  }

  const output = lastMessage || getLastAssistantOutput(request.session);
  const errorOutput = errorMessage || output || "Subsession failed";
  snapshot.status = aborted ? "aborted" : stoppedWithError || errorMessage ? "error" : "done";
  request.onSnapshot?.(snapshot);

  return {
    id: request.session.sessionId,
    status: snapshot.status,
    output: snapshot.status === "error" ? errorOutput : output,
    usage: snapshot.usage,
    toolCounts,
  };
}

async function createSubsession(params: CreateSubsessionParams): Promise<Subsession> {
  const { cwd, onSnapshot, onEvent, session, ...rest } = params;
  let disposed = false;

  const subsession: Subsession = {
    ...rest,
    async exec(input: string, signal?: AbortSignal) {
      if (!session) {
        subsession.result = createErrorResult("Subsession unavailable");
        return;
      }

      subsession.result = await executeTurn({
        session,
        input,
        signal,
        onSnapshot,
        usage: subsession.result.usage,
        onEvent,
      });
      try {
        await saveSubsession(cwd, subsession);
      } catch (error) {
        await subsession.dispose();
        throw error;
      }
    },
    async steer(input: string) {
      if (!session) throw new Error("Subsession unavailable");
      if (!session.isStreaming)
        throw new Error("Subagent is finishing; retry the follow-up shortly");
      const disposition = await session.steer(input);
      if (disposition === "queued" && !session.isStreaming && session.pendingMessageCount > 0) {
        throw new Error("Subagent finished before accepting the message; retry the follow-up");
      }
    },
    async dispose() {
      if (!session || disposed) return;
      disposed = true;
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    },
  };

  try {
    await saveSubsession(cwd, subsession);
  } catch (error) {
    await subsession.dispose();
    throw error;
  }
  return subsession;
}

export async function openSubsession(request: SubsessionRequest): Promise<Subsession> {
  const pid = request.ctx.sessionManager.getSessionId();
  const existing = await findSubsession(request.ctx.cwd, request.id, pid);
  const agentName = existing?.agent ?? request.agent;
  const runtime = await resolveRuntime(request.ctx.cwd, agentName);

  const params: CreateSubsessionParams = {
    cwd: request.ctx.cwd,
    pid,
    title: "Untitled",
    name: existing?.name ?? request.name,
    onEvent: request.onEvent,
    result: {
      status: "done",
      output: "",
      toolCounts: {},
      usage: {
        input: 0,
        output: 0,
        toolCalls: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    runtime,
    onSnapshot: request.onSnapshot,
  };

  try {
    if (!existing && request.id) {
      throw Error(`Subsession not found: ${request.id}`);
    }
    params.session = await createSdkSession(request, runtime);
    params.result.id = params.session.sessionId;
    if (request.onMessages) {
      const messages =
        existing && request.id
          ? await loadSubsessionMessages(request.ctx.cwd, request.id, pid)
          : [...params.session.messages];
      request.onMessages(messages);
    }
    if (existing && request.id) {
      params.title = existing.title;
      params.result.usage = existing.usage;
      params.result.output = await loadSubsessionOutput(request.ctx.cwd, request.id);
    }
  } catch (error) {
    params.result = createErrorResult(error instanceof Error ? error.message : String(error));
    if (request.signal?.aborted) params.result.status = "aborted";
    if (params.session && !params.result.id) {
      params.result.id = params.session.sessionId;
    }
  }

  return createSubsession(params);
}
