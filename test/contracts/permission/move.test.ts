import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import permissionExtension from "../../../src/permission/index.js";
import { writeRules } from "../../../src/permission/storage.js";
import type { AgentMeta, AgentMode } from "../../../src/agent/types.js";
import { makePermissionContext, makePermissionSession } from "../../helpers/permission.js";
import { createWorkspace, type Workspace } from "../../helpers/workspace.js";

let workspace: Workspace;

beforeEach(async () => {
  workspace = await createWorkspace({ prefix: "surgent-move-permission-", changeCwd: true });
});

function setup({
  meta = { description: "test" },
  mode = "assistant",
  hasUI = false,
}: { meta?: AgentMeta; mode?: AgentMode; hasUI?: boolean } = {}) {
  const pi = makePermissionSession(meta, mode);
  const ctx = makePermissionContext(workspace.cwd, hasUI);
  permissionExtension(pi.api);
  const emit = (input: Record<string, unknown>) =>
    pi.event("tool_call")(
      { type: "tool_call", toolCallId: "move", toolName: "move", input } as ToolCallEvent,
      ctx,
    );
  const call = (source: string, dest: string, duplicate?: boolean) =>
    emit({
      source: { file: source, startText: "[", endText: "]" },
      dest: { file: dest, afterText: "anchor" },
      duplicate,
    });
  return { ctx, call, emit };
}

describe("move permission checks", () => {
  it("allows a move between project files in assistant mode", async () => {
    expect(await setup().call("a.txt", "b.txt")).toBeUndefined();
  });

  it.each([
    { source: "secret.txt", dest: "notes.txt" },
    { source: "notes.txt", dest: "secret.txt" },
    { source: "secret.txt", dest: "secret.txt" },
  ])("blocks a move from $source to $dest when secret.txt is denied", async ({ source, dest }) => {
    await writeRules({ project: { file: { "secret.txt": "deny" } } }, workspace.cwd);

    expect(await setup().call(source, dest)).toEqual({
      block: true,
      reason: "Access to this resource is denied by policy rule: secret.txt",
    });
  });

  it.each([
    { source: "private/key.txt", dest: "notes.txt" },
    { source: "notes.txt", dest: "private/key.txt" },
  ])("blocks a duplicate from $source to $dest across a .piignore path", async ({ source, dest }) => {
    await writeFile(join(workspace.cwd, ".piignore"), "private/\n");

    expect(await setup().call(source, dest, true)).toEqual({
      block: true,
      reason: 'Path blocked by .piignore rule "private/"',
    });
  });

  it("requires write access to the source unless the block is duplicated", async () => {
    const { call } = setup({ meta: { description: "test", "files.write": ["src/**"] } });
    const blocked = { block: true, reason: "Access to this resource is beyond allowed scope" };

    expect(await call("docs/a.md", "src/a.ts")).toEqual(blocked);
    expect(await call("docs/a.md", "src/a.ts", true)).toBeUndefined();
    expect(await call("src/a.ts", "docs/a.md", true)).toEqual(blocked);
  });

  it("requires read access to a duplicated source", async () => {
    const { call } = setup({ meta: { description: "test", "files.read": ["src/**"] } });

    expect(await call("docs/a.md", "src/a.ts", true)).toEqual({
      block: true,
      reason: "Access to this resource is beyond allowed scope",
    });
  });

  it.each([
    { title: "each file of a move", source: "a.txt", dest: "b.txt", duplicate: false, prompts: 2 },
    { title: "only the destination of a duplicate", source: "a.txt", dest: "b.txt", duplicate: true, prompts: 1 },
    { title: "one file once when moving within it", source: "a.txt", dest: "a.txt", duplicate: false, prompts: 1 },
  ])("asks for $title in restricted mode", async ({ source, dest, duplicate, prompts }) => {
    const { ctx, call } = setup({ mode: "restricted", hasUI: true });
    ctx.ui.custom.mockResolvedValue({ allowed: true });

    expect(await call(source, dest, duplicate)).toBeUndefined();
    expect(ctx.ui.custom).toHaveBeenCalledTimes(prompts);
  });

  it("blocks the move when the user rejects the second file", async () => {
    const { ctx, call } = setup({ mode: "restricted", hasUI: true });
    ctx.ui.custom.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false });

    expect(await call("a.txt", "b.txt")).toMatchObject({
      block: true,
      reason: expect.stringContaining("User rejected"),
    });
  });

  it.each([
    { title: "no files", input: {} },
    { title: "no destination", input: { source: { file: "a.txt" } } },
    { title: "no source", input: { dest: { file: "b.txt" } } },
  ])("blocks a move with $title", async ({ input }) => {
    expect(await setup({ mode: "yolo" }).emit(input)).toMatchObject({ block: true });
  });
});
