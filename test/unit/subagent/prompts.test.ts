import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { SubagentPrompts } from "../../../src/subagent/prompts.js";
import { commandContext } from "../../helpers/commands.js";

function setup() {
  const fixture = commandContext("/unused");
  const prompts = new SubagentPrompts(vi.fn());
  const child = prompts.bind(fixture.ui as unknown as ExtensionUIContext, "worker");
  return { ...fixture, prompts, child };
}

describe("child prompt routing", () => {
  it("uncovers the editor for native dialogs and restores the child view afterward", async () => {
    const fixture = setup();
    const parent = fixture.ui as unknown as ExtensionUIContext;
    parent.confirm = vi.fn().mockResolvedValue(true);
    const visibility = vi.fn();
    const answer = fixture.child.confirm("Permission", "Allow?");
    expect(parent.confirm).not.toHaveBeenCalled();
    await fixture.prompts.open(visibility);
    await expect(answer).resolves.toBe(true);
    expect(visibility.mock.calls).toEqual([[true], [false]]);
    expect(parent.confirm).toHaveBeenCalledWith("[worker] Permission", "Allow?", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("cancels a parked dialog when its own signal aborts without opening it", async () => {
    const fixture = setup();
    const controller = new AbortController();
    const answer = fixture.child.confirm("Permission", "Allow?", { signal: controller.signal });
    expect(fixture.prompts.waiting).toBe(true);
    controller.abort();
    await expect(answer).resolves.toBe(false);
    expect(fixture.prompts.waiting).toBe(false);
    await fixture.prompts.open();
    expect(fixture.ui.custom).not.toHaveBeenCalled();
  });

  it("opens a queued prompt only on request and returns its actual answer", async () => {
    const fixture = setup();
    const answer = fixture.child.custom<string>((_tui, _theme, _keys, done) => ({
      render: () => ["Question"], invalidate() {}, handleInput: () => done("approved"),
    }));
    expect(fixture.prompts.waiting).toBe(true);
    expect(fixture.ui.custom).not.toHaveBeenCalled();
    fixture.interact((component) => component.handleInput?.("\r"));
    await fixture.prompts.open();
    await expect(answer).resolves.toBe("approved");
    expect(fixture.ui.custom).toHaveBeenCalledWith(expect.any(Function), { overlay: true });
    expect(fixture.prompts.waiting).toBe(false);
  });

  it("closes an active child prompt and returns no approval when its run is cancelled", async () => {
    const fixture = setup();
    const shown = Promise.withResolvers<void>();
    const answer = fixture.child.custom<boolean | undefined>(() => ({ render: () => ["Allow?"], invalidate() {} }));
    fixture.interact(() => { shown.resolve(); });
    const opened = fixture.prompts.open();
    await shown.promise;
    fixture.prompts.cancel();
    await opened;
    await expect(answer).resolves.toBeUndefined();
    expect(fixture.prompts.waiting).toBe(false);
    await expect(fixture.child.custom(() => ({ render: () => [], invalidate() {} }))).resolves.toBeUndefined();
    expect(fixture.ui.custom).toHaveBeenCalledOnce();
  });
});
