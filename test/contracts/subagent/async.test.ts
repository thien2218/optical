import { createAgentSession, initTheme, type ExtensionCommandContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import subagent from "../../../src/subagent/index.js";
import { assistantMessage } from "../../helpers/commands.js";
import { recordExtension } from "../../helpers/extension.js";
import { subagentSetup } from "../../helpers/subagent.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, createAgentSession: vi.fn(), DefaultResourceLoader: vi.fn(class { reload = vi.fn(async () => {}); }) };
});
beforeAll(() => { initTheme("dark", false); });
afterEach(() => { vi.clearAllMocks(); vi.mocked(createAgentSession).mockReset(); });

async function setup() {
  const fixture = await subagentSetup();
  subagent(fixture.extension.api);
  onTestFinished(async () => {
    await fixture.extension.event("session_shutdown")({ type: "session_shutdown", reason: "quit" }, fixture.ctx);
  });
  const completed = Promise.withResolvers<void>();
  fixture.sendMessage.mockImplementation(() => completed.resolve());
  const tool = fixture.extension.tool("subagent");
  const run = (params: { id?: string; name?: string; task?: string } = {}, signal?: AbortSignal) =>
    tool.execute(crypto.randomUUID(), { agent: "worker", task: "Inspect code", ...params }, signal, undefined, fixture.ctx);
  const widget = () => {
    const call = fixture.ui.setWidget.mock.calls.find(([key, content]) => key === "subagents" && typeof content === "function");
    if (!call || typeof call[1] !== "function") throw new Error("Missing subagent widget");
    const component = call[1](fixture.tui, fixture.ui.theme);
    onTestFinished(() => component.dispose?.());
    return component;
  };
  return { ...fixture, run, completed: completed.promise, widget };
}

function text(component: Component, width = 100) {
  return component.render(width).map(stripTerminalSequences).join("\n");
}

describe("background subagents", () => {
  it("cancels an in-flight startup without waiting and disposes a late SDK arrival", async () => {
    const fixture = await setup();
    const starting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const create = vi.mocked(createAgentSession).getMockImplementation()!;
    vi.mocked(createAgentSession).mockImplementationOnce(async (options) => {
      starting.resolve();
      await release.promise;
      const result = await create(options);
      vi.mocked(result.session.dispose).mockImplementation(() => { disposed.resolve(); });
      return result;
    });
    const launching = fixture.run();
    const rejected = expect(launching).rejects.toThrow(/abort/i);
    await starting.promise;
    try {
      await fixture.extension.event("session_shutdown")({ type: "session_shutdown", reason: "reload" }, fixture.ctx);
      await rejected;
      expect(fixture.sessions).toHaveLength(0);
    } finally {
      release.resolve();
      await disposed.promise;
    }
    expect(fixture.sessions[0]!.prompt).not.toHaveBeenCalled();
    expect(fixture.sendMessage).not.toHaveBeenCalled();
  });

  it("resumes a follow-up arriving during completion instead of steering a closing runtime", async () => {
    const fixture = await setup();
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.turns.push((session) => {
      session.extensionRunner.emit.mockImplementationOnce(async () => {
        closing.resolve();
        await release.promise;
      });
      session.emit({ type: "message_end", message: assistantMessage("Initial result") });
    });
    await fixture.run();
    await closing.promise;
    const resumed = Promise.withResolvers<void>();
    fixture.sendMessage.mockImplementation(() => {
      if (fixture.sendMessage.mock.calls.length === 2) resumed.resolve();
    });
    const followup = fixture.run({ id: "worker", task: "Late follow-up" });
    try {
      expect(fixture.sessions).toHaveLength(1);
      expect(fixture.sessions[0]!.steer).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await followup;
      await resumed.promise;
    }
    expect(fixture.sessions).toHaveLength(2);
    expect(fixture.sessions[1]!.prompt).toHaveBeenCalledWith("Late follow-up");
  });

  it("returns before completion, keeps a lowercase bounded widget, and delivers the result after disposing", async () => {
    const fixture = await setup();
    const release = Promise.withResolvers<void>();
    fixture.turns.push(async (session) => {
      await release.promise;
      session.emit({ type: "message_end", message: assistantMessage("Finished independently") });
    });
    try {
      const result = await fixture.run({ name: "investigator" });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Running in background") });
      expect(fixture.sendMessage).not.toHaveBeenCalled();
      expect(fixture.sessions[0]!.dispose).not.toHaveBeenCalled();
      const widget = fixture.widget();
      const rendered = text(widget);
      expect(rendered).toContain("subagents");
      expect(rendered).not.toContain("Subagents");
      expect(rendered).toContain("investigator");
      expect(rendered).toContain("1 running");
      for (const width of [2, 10, 30, 80]) {
        expect(widget.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
      }
    } finally {
      release.resolve();
      await fixture.completed;
    }
    expect(fixture.sessions[0]!.dispose).toHaveBeenCalledOnce();
    expect(fixture.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      customType: "subagent_result", content: expect.stringContaining("Finished independently"),
      details: expect.objectContaining({ name: "investigator", status: "done" }),
    }), { triggerTurn: true, deliverAs: "followUp" });
    expect(text(fixture.widget())).toContain("completed");
  });

  it("steers a live child by name without opening a second runtime or inheriting launch cancellation", async () => {
    const fixture = await setup();
    const release = Promise.withResolvers<void>();
    fixture.turns.push(async (session) => {
      await release.promise;
      session.emit({ type: "message_end", message: assistantMessage("Done") });
    });
    try {
      const controller = new AbortController();
      await fixture.run({}, controller.signal);
      controller.abort();
      expect(fixture.sessions[0]!.abort).not.toHaveBeenCalled();
      await fixture.run({ id: "worker", task: "Also inspect tests" });
      expect(fixture.sessions).toHaveLength(1);
      expect(fixture.sessions[0]!.steer).toHaveBeenCalledWith("Also inspect tests");
    } finally {
      release.resolve();
      await fixture.completed;
    }
  });

  it("resumes a completed named session with its saved conversation", async () => {
    const fixture = await setup();
    await fixture.run();
    await fixture.completed;
    const id = fixture.sessions[0]!.sessionId;
    const resumed = Promise.withResolvers<void>();
    fixture.sendMessage.mockImplementation(() => resumed.resolve());
    await fixture.run({ id: "worker", task: "Follow-up" });
    await resumed.promise;
    expect(fixture.sessions).toHaveLength(2);
    expect(fixture.sessions[1]!.sessionId).toBe(id);
    expect(fixture.sessions[1]!.messages.filter((message) => message.role === "assistant")).toHaveLength(2);
    expect(fixture.sessions[1]!.prompt).toHaveBeenCalledWith("Follow-up");
  });

  it("surfaces provider failures asynchronously and releases the child", async () => {
    const fixture = await setup();
    fixture.turns.push(() => { throw new Error("provider failed"); });
    await fixture.run();
    await fixture.completed;
    expect(fixture.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("provider failed"), details: expect.objectContaining({ status: "error" }),
    }), expect.anything());
    expect(fixture.sessions[0]!.dispose).toHaveBeenCalledOnce();
  });

  it("aborts active work at parent shutdown without delivering a result to the replaced session", async () => {
    const fixture = await setup();
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    fixture.turns.push(async (session) => {
      session.abort.mockImplementation(async () => { aborted.resolve(); });
      started.resolve();
      await aborted.promise;
    });
    await fixture.run();
    await started.promise;
    await fixture.extension.event("session_shutdown")({ type: "session_shutdown", reason: "reload" }, fixture.ctx);
    expect(fixture.sessions[0]!.abort).toHaveBeenCalledOnce();
    expect(fixture.sessions[0]!.dispose).toHaveBeenCalledOnce();
    expect(fixture.sendMessage).not.toHaveBeenCalled();
  });

  it("restores named children after reload without starting their runtimes", async () => {
    const fixture = await setup();
    await fixture.run({ name: "saved-worker" });
    await fixture.completed;
    const extension = recordExtension({ events: fixture.extension.api.events, sendMessage: vi.fn(), registerMessageRenderer: vi.fn() });
    subagent(extension.api);
    await extension.event("session_start")({ type: "session_start", reason: "reload" }, fixture.ctx);
    try {
      expect(fixture.sessions).toHaveLength(1);
      const call = fixture.ui.setWidget.mock.calls.filter(([key, content]) => key === "subagents" && typeof content === "function").at(-1)!;
      const factory = call[1];
      if (typeof factory !== "function") throw new Error("Missing restored widget");
      const component = factory(fixture.tui, fixture.ui.theme);
      try {
        expect(text(component)).toContain("saved-worker");
        expect(text(component)).toContain("completed");
      } finally {
        component.dispose?.();
      }
    } finally {
      await extension.event("session_shutdown")({ type: "session_shutdown", reason: "quit" }, fixture.ctx);
    }
  });

  it("parks child dialogs instead of stealing focus and cancels them at shutdown", async () => {
    const fixture = await setup();
    const release = Promise.withResolvers<void>();
    fixture.turns.push(async () => { await release.promise; });
    try {
      await fixture.run();
      const childUI = fixture.sessions[0]!.bindExtensions.mock.calls[0]![0]!.uiContext as ExtensionUIContext;
      const answer = childUI.custom<string | undefined>(() => ({ render: () => ["permission"], invalidate() {} }));
      expect(fixture.ui.custom).not.toHaveBeenCalled();
      expect(text(fixture.widget())).toContain("waiting · input needed");
      release.resolve();
      await fixture.completed;
      await expect(answer).resolves.toBeUndefined();
      expect(fixture.ui.custom).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await fixture.completed;
    }
  });
});

describe("subagent session navigation", () => {
  it("keeps the selected transcript open when its runtime finishes", async () => {
    const fixture = await setup();
    const release = Promise.withResolvers<void>();
    fixture.turns.push(async (session) => {
      await release.promise;
      session.emit({ type: "message_end", message: assistantMessage("Visible final result") });
    });
    await fixture.run();
    fixture.ui.custom.mockImplementationOnce(async <Result>(factory: Parameters<ExtensionUIContext["custom"]>[0]) => {
      const done = vi.fn();
      const component = await factory(fixture.tui, fixture.ui.theme, fixture.keybindings, done);
      try {
        release.resolve();
        await fixture.completed;
        expect(fixture.sessions[0]!.dispose).toHaveBeenCalledOnce();
        expect(text(component)).toContain("Visible final result");
        expect(done).not.toHaveBeenCalled();
        component.handleInput?.("\u001b");
        expect(done).toHaveBeenCalledOnce();
      } finally {
        component.dispose?.();
      }
      return undefined as Result;
    });
    try {
      await fixture.extension.command("subagents").handler("worker", fixture.ctx as unknown as ExtensionCommandContext);
      expect(fixture.ui.notify).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await fixture.completed;
    }
  });

  it("uses a full-screen overlay, preserves per-child drafts, and returns to main only on escape", async () => {
    const fixture = await setup();
    await fixture.run();
    await fixture.completed;
    const second = Promise.withResolvers<void>();
    fixture.sendMessage.mockImplementation(() => second.resolve());
    await fixture.run();
    await second.promise;
    fixture.ui.custom.mockImplementationOnce(async <Result>(factory: Parameters<ExtensionUIContext["custom"]>[0], options: Parameters<ExtensionUIContext["custom"]>[1]) => {
      expect(options).toMatchObject({ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } });
      const done = vi.fn();
      const component = await factory(fixture.tui, fixture.ui.theme, fixture.keybindings, done);
      try {
        expect(text(component)).toContain("Complete");
        expect(component.render(100)).toHaveLength(40);
        component.handleInput?.("first draft");
        component.handleInput?.("\t");
        component.handleInput?.("\u001b[B");
        component.handleInput?.("\r");
        expect(text(component)).toContain("worker-2 / Inspect code");
        expect(text(component)).not.toContain("first draft");
        component.handleInput?.("second draft");
        component.handleInput?.("\t");
        component.handleInput?.("\u001b[A");
        component.handleInput?.("\r");
        expect(text(component)).toContain("first draft");
        expect(text(component)).not.toContain("second draft");
        expect(done).not.toHaveBeenCalled();
        component.handleInput?.("\u001b");
        expect(done).toHaveBeenCalledOnce();
      } finally {
        component.dispose?.();
      }
      return undefined as Result;
    });
    await fixture.extension.command("subagents").handler("worker", fixture.ctx as unknown as ExtensionCommandContext);
    expect(fixture.ui.notify).not.toHaveBeenCalled();
  });
});
