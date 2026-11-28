import { writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import permissionExtension from "../../../src/permission/index.js";
import { writeRules } from "../../../src/permission/storage.js";
import type { AgentMeta, AgentMode } from "../../../src/agent/types.js";
import { makePermissionContext, makePermissionSession } from "../../helpers/permission.js";
import { createWorkspace, type Workspace } from "../../helpers/workspace.js";

let workspace: Workspace;

beforeEach(async () => {
  workspace = await createWorkspace({ prefix: "surgent-patch-permission-", changeCwd: true });
});

function setup({
  meta = { description: "test" },
  mode = "assistant",
  hasUI = false,
}: { meta?: AgentMeta; mode?: AgentMode; hasUI?: boolean } = {}) {
  const pi = makePermissionSession(meta, mode);
  const ctx = makePermissionContext(workspace.cwd, hasUI);
  permissionExtension(pi.api);
  const call = (file: string) =>
    pi.event("tool_call")(
      {
        type: "tool_call",
        toolCallId: "patch",
        toolName: "patch",
        input: { file, edits: [{ afterText: "anchor", insert: "added" }] },
      } as ToolCallEvent,
      ctx,
    );
  return { ctx, call };
}

describe("patch permission checks", () => {
  it("allows a patch to a project file in assistant mode", async () => {
    expect(await setup().call("notes.txt")).toBeUndefined();
  });

  it("blocks a patch to a denied path", async () => {
    await writeRules({ project: { file: { "secret.txt": "deny" } } }, workspace.cwd);

    expect(await setup().call("secret.txt")).toEqual({
      block: true,
      reason: "Access to this resource is denied by policy rule: secret.txt",
    });
  });

  it("blocks a patch to a .piignore path", async () => {
    await writeFile(join(workspace.cwd, ".piignore"), "private/\n");

    expect(await setup().call("private/key.txt")).toEqual({
      block: true,
      reason: 'Path blocked by .piignore rule "private/"',
    });
  });

  it("applies the agent's write scope", async () => {
    const { call } = setup({ meta: { description: "test", "files.write": ["src/**"] } });

    expect(await call("docs/b.md")).toEqual({
      block: true,
      reason: "Access to this resource is beyond allowed scope",
    });
    expect(await call("src/a.ts")).toBeUndefined();
  });

  it("asks before patching in restricted mode and follows the answer", async () => {
    const { ctx, call } = setup({ mode: "restricted", hasUI: true });

    ctx.ui.custom.mockResolvedValueOnce({ allowed: true });
    expect(await call("a.txt")).toBeUndefined();

    ctx.ui.custom.mockResolvedValueOnce({ allowed: false });
    expect(await call("a.txt")).toMatchObject({
      block: true,
      reason: expect.stringContaining("User rejected"),
    });
    expect(ctx.ui.custom).toHaveBeenCalledTimes(2);
  });

  it("asks before patching outside the allowed roots", async () => {
    // The temp directory is an allowed root, so use the filesystem root.
    const outside = join(parse(workspace.root).root, "surgent-outside.txt");

    expect(await setup().call(outside)).toEqual({
      block: true,
      reason: "Permission request requires interactive UI",
    });
  });
});
