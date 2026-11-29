import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createEventBus, type BeforeAgentStartEvent, type ExtensionContext, type ModelSelectEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import agentExtension from "../../../src/agent/index.js";
import { buildCwdSection } from "../../../src/agent/helpers.js";
import { getState } from "../../../src/state.js";
import { resolveReadGrant } from "../../../src/permission/resolution.js";
import { getPiPath } from "../../../src/utils.js";
import { agentWorkspace } from "../../helpers/agent.js";
import { recordExtension } from "../../helpers/extension.js";

async function setup(
  { tools = ["read", "subagent", "codemode", "tool_search"], modelId }: { tools?: string[]; modelId?: string } = {},
) {
  const workspace = await agentWorkspace();
  let activeTools = tools;
  const extension = recordExtension({
    events: createEventBus(),
    getAllTools: () => ["read", "ls", "find", "subagent", "codemode", "tool_search", "mcp__docs__search"].map((name) => ({
      name, description: name, parameters: Type.Object({}), exposure: name.startsWith("mcp__") ? "deferred" : "direct",
      sourceInfo: { path: "test:agent", source: "test", scope: "temporary", origin: "top-level" },
    })),
    getActiveTools: () => activeTools,
    setActiveTools: (names) => { activeTools = names; },
  });
  const notify = vi.fn<ExtensionContext["ui"]["notify"]>();
  const shutdown = vi.fn<ExtensionContext["shutdown"]>();
  const ctx = {
    cwd: workspace.cwd,
    model: modelId ? { id: modelId } : undefined,
    sessionManager: { getEntries: () => [], getSessionId: () => "child-session" },
    ui: { notify, setStatus: vi.fn(), theme: { fg: (_color: string, text: string) => text } },
    shutdown,
  } as unknown as ExtensionContext;
  agentExtension(extension.api);
  onTestFinished(async () => {
    await extension.event("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
  });
  return {
    ...workspace,
    ctx,
    extension,
    notify,
    shutdown,
    start: () => extension.event("session_start")({ type: "session_start", reason: "startup" }, ctx),
  };
}

describe("agent startup", () => {
  it("keeps pi's tool selection when the profile omits tools", async () => {
    const context = await setup();
    await writeFile(join(context.local, "general.md"), "---\ndescription: General\n---\nInstructions");

    await context.start();

    expect(context.extension.api.getActiveTools()).toEqual(["read", "subagent", "codemode", "tool_search"]);
    expect(context.shutdown).not.toHaveBeenCalled();
  });

  it("allows an explicit profile choice to declare a deferred native tool", async () => {
    const context = await setup();
    await writeFile(join(context.local, "general.md"), '---\ndescription: General\ntools: [mcp__docs__search]\n---\nInstructions');
    await context.start();

    expect(context.extension.api.getActiveTools()).toEqual(["mcp__docs__search"]);
  });

  it("enforces only parent policy when a saved subsession starts directly", async () => {
    const context = await setup();
    await writeFile(join(context.cwd, "private.txt"), "Harmless fixture");
    await writeFile(getPiPath("subsessions", context.cwd), JSON.stringify({
      "child-session": { pid: "parent-session" },
    }));
    await writeFile(getPiPath("permissions", context.cwd), JSON.stringify({
      "parent-session": { file: { "private.txt": "deny" } },
      "child-session": { file: { "private.txt": "read" } },
    }));

    await context.start();
    const grant = await resolveReadGrant(
      "private.txt", getState(context.extension.api), context.ctx,
    );

    expect(grant.denied).toContain("private.txt");
    expect(context.shutdown).not.toHaveBeenCalled();
  });

  it("applies the overriding general profile instead of shipped instructions", async () => {
    const context = await setup();
    await writeFile(join(context.local, "general.md"), "---\ndescription: Local general\ntools: [read]\n---\nLocal instructions");

    await context.start();

    expect(getState(context.extension.api).getAgent().body).toBe("Local instructions");
    expect(context.extension.api.getActiveTools()).toEqual(["read"]);
    expect(context.shutdown).not.toHaveBeenCalled();
  });

  it("requests shutdown for invalid general instead of continuing with global or unrestricted settings", async () => {
    const context = await setup();
    await writeFile(join(context.global, "general.md"), "---\ndescription: Global general\n---\nGlobal instructions");
    await writeFile(join(context.local, "general.md"), "---\ndescription: Local general\ntools: read\n---\nLocal instructions");

    await context.start();

    expect(context.shutdown).toHaveBeenCalledOnce();
    expect(context.notify).toHaveBeenCalledWith(expect.stringMatching(/Invalid agent "general".*tools/), "error");
    expect(context.extension.api.getActiveTools()).toEqual([]);
    expect(() => getState(context.extension.api)).toThrow();
  });

  it("stops startup when the local agents directory cannot be read", async () => {
    const context = await setup();
    await rm(context.local, { recursive: true });
    await writeFile(context.local, "Not a directory");

    await context.start();

    expect(context.shutdown).toHaveBeenCalledOnce();
    expect(context.notify).toHaveBeenCalledWith(expect.stringContaining("ENOTDIR"), "error");
    expect(context.extension.api.getActiveTools()).toEqual([]);
  });

  it("disposes old session state and resize listener when the next profile is invalid", async () => {
    const context = await setup();
    const listeners = process.stdout.listenerCount("resize");
    await context.start();
    const state = getState(context.extension.api);
    expect(process.stdout.listenerCount("resize")).toBe(listeners + 1);
    await writeFile(join(context.local, "general.md"), "Malformed");

    await context.start();

    expect(context.shutdown).toHaveBeenCalledOnce();
    expect(() => state.getAgent()).toThrow("unavailable");
    expect(process.stdout.listenerCount("resize")).toBe(listeners);
  });
});

describe("file tool selection", () => {
  it.each([
    { modelId: "gpt-5", tools: "[read, edit, write]", expected: ["read", "patch"] },
    { modelId: "gpt-5", tools: "[read, edit]", expected: ["read", "edit"] },
    { modelId: "claude-sonnet-4-5", tools: "[read, edit, write]", expected: ["read", "edit", "write"] },
  ])("starts $modelId with $expected for profile tools $tools", async ({ modelId, tools, expected }) => {
    const context = await setup({ modelId });
    await writeFile(join(context.local, "general.md"), `---\ndescription: General\ntools: ${tools}\n---\nInstructions`);

    await context.start();

    expect(context.extension.api.getActiveTools()).toEqual(expected);
  });

  it("selects from pi's active tools when the profile omits tools", async () => {
    const context = await setup({ tools: ["read", "edit", "write", "bash"], modelId: "gpt-5" });

    await context.start();

    expect(context.extension.api.getActiveTools()).toEqual(["read", "bash", "patch"]);
  });

  it.each([
    { tools: ["read", "edit", "write"], patched: ["read", "patch"] },
    { tools: ["read", "edit"], patched: ["read", "edit"] },
  ])("swaps $tools on model changes and restores them afterwards", async ({ tools, patched }) => {
    const context = await setup({ tools });
    await context.start();
    const select = (id: string) => context.extension.event("model_select")(
      { type: "model_select", model: { id }, previousModel: undefined, source: "set" } as ModelSelectEvent,
      context.ctx,
    );

    await select("gpt-5");
    expect(context.extension.api.getActiveTools()).toEqual(patched);
    await select("claude-sonnet-4-5");
    expect(context.extension.api.getActiveTools()).toEqual(tools);
  });
});

describe("delegation prompt", () => {
  it("lists configured profiles only while the subagent tool is active", async () => {
    const context = await setup();
    await writeFile(join(context.local, "worker.md"), "---\ndescription: Test worker\n---\nWorker instructions");
    await context.start();
    const sections: Record<string, string> = {};
    const prompt = () => context.extension.event("before_agent_start")({
      type: "before_agent_start", messageType: "user", prompt: "Task", systemPrompt: "",
      systemPromptOptions: { cwd: context.cwd, sections },
    } as unknown as BeforeAgentStartEvent, context.ctx);

    await prompt();
    expect(sections.subagent).toContain("- worker: Test worker");
    expect(sections.subagent).not.toContain("- general:");

    context.extension.api.setActiveTools(["read"]);
    await prompt();
    expect(sections).not.toHaveProperty("subagent");
    expect(context.shutdown).not.toHaveBeenCalled();
  });

  it("omits hidden profiles from the subagent list", async () => {
    const context = await setup();
    await writeFile(join(context.local, "worker.md"), "---\ndescription: Test worker\n---\nWorker instructions");
    await writeFile(join(context.local, "secret.md"), "---\ndescription: Secret worker\nhidden: true\n---\nSecret instructions");
    await context.start();
    const sections: Record<string, string> = {};

    await context.extension.event("before_agent_start")({
      type: "before_agent_start", messageType: "user", prompt: "Task", systemPrompt: "",
      systemPromptOptions: { cwd: context.cwd, sections },
    } as unknown as BeforeAgentStartEvent, context.ctx);

    expect(sections.subagent).toContain("- worker: Test worker");
    expect(sections.subagent).not.toContain("secret");
  });
});

describe("cwd prompt", () => {
  it("replaces Pi's cwd section with the environment section", async () => {
    const context = await setup();
    await context.start();
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const sections: Record<string, string> = {};
    await context.extension.event("before_agent_start")({
      type: "before_agent_start", messageType: "user", prompt: "Task", systemPrompt: "",
      systemPromptOptions: { cwd: context.cwd, sections },
    } as unknown as BeforeAgentStartEvent, context.ctx);
    expect(sections.cwd).toBe(buildCwdSection(context.cwd));
  });
});
