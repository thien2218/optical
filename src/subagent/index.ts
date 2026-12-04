import {
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { openSubsession } from "./subsession.js";
import { getState } from "../state.js";
import { formatSnapshotText, truncateText } from "./helpers.js";
import type { Cost, SubsessionRequest, SubsessionSnapshot } from "./types.js";
import { getPiPath, renderResultText } from "../utils.js";
import { SubagentManager } from "./manager.js";
import { renderSubagentWidget, SubagentView, SUBAGENT_SHORTCUT } from "./view.js";

export default function (pi: ExtensionAPI) {
  const costs = new Map<string, Cost>();
  const manager = new SubagentManager(pi);
  let widgetInstalled = false;
  let viewOpen = false;

  function installWidget(ctx: ExtensionContext) {
    if (!ctx.hasUI || widgetInstalled) return;
    widgetInstalled = true;
    ctx.ui.setWidget(
      "subagents",
      (tui, theme) => {
        const unsubscribe = manager.subscribe(() => tui.requestRender());
        const timer = setInterval(() => {
          if (manager.entries.some((entry) => entry.run)) tui.requestRender();
        }, 1000);
        timer.unref();
        return {
          render: (width) =>
            renderSubagentWidget(
              manager.entries,
              width,
              theme,
              undefined,
              Math.max(1, Math.min(5, Math.floor(tui.terminal.rows / 4))),
            ),
          invalidate() {},
          dispose() {
            unsubscribe();
            clearInterval(timer);
          },
        };
      },
      { placement: "aboveEditor" },
    );
  }

  async function showSessions(ctx: ExtensionContext, reference?: string) {
    if (!ctx.hasUI) {
      ctx.ui.notify("Subagent navigation requires interactive mode", "warning");
      return;
    }
    if (viewOpen) return;
    viewOpen = true;
    try {
      installWidget(ctx);
      await manager.restore(ctx);
      const selected = reference ? manager.find(reference) : undefined;
      if (reference && !selected) throw new Error(`Unknown subagent: ${reference}`);
      let view: SubagentView | undefined;
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) => {
          view = new SubagentView(tui, theme, ctx, manager, done, selected);
          return view;
        },
        {
          overlay: true,
          onHandle: (handle) => view?.setOverlay(handle),
          overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 },
        },
      );
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      viewOpen = false;
    }
  }

  pi.registerCommand("subagents", {
    description: "Switch between subagent sessions; optionally supply a name or ID",
    handler: (args, ctx) => showSessions(ctx, args.trim() || undefined),
  });

  pi.registerShortcut(SUBAGENT_SHORTCUT, {
    description: "Open subagent sessions",
    handler: (ctx) => showSessions(ctx),
  });

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    installWidget(ctx);
    await manager.restore(ctx);
  });

  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const content =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
    return renderResultText(content, theme, options.expanded, options.keyHint);
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "subagent") return;
    const cost = costs.get(event.toolCallId);
    costs.delete(event.toolCallId);
    if (!cost) return;
    // Parent model usage already accounts for tokens consumed from the result.
    return { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost } };
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    exposure: "model-only",
    description:
      "Run or resume a task in a separate session using a configured agent. In interactive mode, returns a name and ID immediately; completion arrives automatically as a subagent_result message. Keep working meanwhile. Supplying a running session's ID or name steers it; a finished session resumes. Without UI, waits for the result.",
    parameters: Type.Object({
      id: Type.Optional(
        Type.String({
          description: "Session ID or name to resume or steer; omit to start a new session",
        }),
      ),
      agent: Type.String({ description: "Agent profile name" }),
      name: Type.Optional(
        Type.String({
          description: "Short display name for a new subagent; duplicates are suffixed",
        }),
      ),
      task: Type.String({ description: "Self-contained task brief" }),
    }),
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      if (ctx.hasUI) {
        installWidget(ctx);
        return withFileMutationQueue(
          getPiPath("subsessionsDir", ctx.cwd, params.id ?? toolCallId),
          async () => {
            const entry = await manager.start(ctx, params, signal);
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Subagent: ${entry.name}\nSubagent ID: ${entry.id}\nRunning in background. Completion will arrive automatically.`,
                },
              ],
              details: { id: entry.id, name: entry.name, status: entry.status, usage: entry.usage },
            };
          },
        );
      }
      return withFileMutationQueue(
        getPiPath("subsessionsDir", ctx.cwd, params.id ?? toolCallId),
        async () => {
          let snapshot: SubsessionSnapshot | undefined;
          const request: SubsessionRequest = {
            ctx,
            state: getState(pi),
            id: params.id,
            agent: params.agent,
            signal,
            onSnapshot: (nextSnapshot) => {
              snapshot = nextSnapshot;
              onUpdate?.({ content: [], details: nextSnapshot });
            },
          };

          const subsession = await openSubsession(request);
          const previousCost = { ...subsession.result.usage.cost };
          try {
            if (subsession.result.status === "done") {
              await subsession.exec(params.task, signal);
            }
            if (subsession.result.status === "error") {
              let message = subsession.result.output || "Subsession failed";
              if (subsession.result.id) message += `\n\nSubagent ID: ${subsession.result.id}`;
              throw new Error(message);
            }
            return {
              content: [
                {
                  type: "text",
                  text: subsession.result.id
                    ? `Subagent ID: ${subsession.result.id}\n\n${subsession.result.output}`
                    : subsession.result.output,
                },
              ],
              details: snapshot ?? {
                status: subsession.result.status,
                usage: subsession.result.usage,
              },
            };
          } finally {
            // Attach cost on tool_result so failed executions are accounted for too.
            const cost = subsession.result.usage.cost;
            costs.set(toolCallId, {
              input: cost.input - previousCost.input,
              output: cost.output - previousCost.output,
              cacheRead: cost.cacheRead - previousCost.cacheRead,
              cacheWrite: cost.cacheWrite - previousCost.cacheWrite,
              total: cost.total - previousCost.total,
            });
            await subsession.dispose();
          }
        },
      );
    },
    renderCall(args, theme) {
      return {
        render(width: number) {
          return new Text(
            `${theme.fg("toolTitle", "subagent")} ${theme.fg("accent", args.agent)} ${theme.fg("dim", `"${truncateText(args.task ?? "", width * 4 - 50)}"`)}\n`,
            0,
            0,
          ).render(width);
        },
        invalidate() {},
      };
    },
    renderResult(result, { expanded, isPartial }, theme, ctx) {
      if (!isPartial) {
        const output = result.content[0];
        const text = output?.type === "text" ? output.text : "";
        return renderResultText(text, theme, expanded, ctx.keyHint);
      }

      const snapshot = result.details as SubsessionSnapshot | undefined;
      if (!snapshot?.toolsUsed) {
        return new Text(theme.fg("toolOutput", `Subagent ${ctx.args.agent}: starting`), 0, 0);
      }

      return {
        render(width: number) {
          const heading = new Text(theme.bold(`${ctx.args.agent}: ${snapshot.status}`), 0, 0);
          const lines = [...heading.render(width), ...formatSnapshotText(snapshot, width)];
          return lines.map((line) => theme.fg("toolOutput", line));
        },
        invalidate() {},
      };
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    costs.clear();
    await manager.shutdown();
    if (ctx.hasUI) ctx.ui.setWidget("subagents", undefined);
  });
}
