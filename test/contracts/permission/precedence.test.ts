import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createEventBus, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePermissionContext, makePermissionSession } from "../../helpers/permission.js";
import { createWorkspace, type Workspace } from "../../helpers/workspace.js";
import { recordExtension } from "../../helpers/extension.js";
import permissionExtension from "../../../src/permission/index.js";
import { writeRules } from "../../../src/permission/storage.js";
import type { AgentMeta } from "../../../src/agent/types.js";

let meta: AgentMeta;

let workspace: Workspace;

beforeEach(async () => {
  workspace = await createWorkspace({ prefix: "surgent-permission-contract-", changeCwd: true });
  meta = { description: "test" };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("permission command contract", () => {
  it("rejects headless /permissions without opening UI or reading broken storage", async () => {
    await writeFile(join(workspace.cwd, ".pi", "permissions.json"), "not-json");
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);
    permissionExtension(pi.api);

    expect(pi.command("permissions")).toBeDefined();
    await expect(pi.command("permissions").handler("", ctx)).resolves.toBeUndefined();

    expect(ctx.ui.notify).toHaveBeenCalledWith("The /permissions command requires an interactive UI.", "error");
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });
});

describe("permission precedence contract", () => {
  it.each([
    { alias: "alias.ts", target: "src/target.ts", blocked: false },
    { alias: "src/alias.ts", target: "private/target.ts", blocked: true },
  ])("applies agent file allowlists to $target, not $alias", async ({ alias, target, blocked }) => {
    await mkdir(join(workspace.cwd, "src"));
    await mkdir(join(workspace.cwd, "private"));
    await writeFile(join(workspace.cwd, target), "test");
    await symlink(join(workspace.cwd, target), join(workspace.cwd, alias));
    meta = { description: "test", "files.read": ["src/**"] };
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);
    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "read", input: { path: alias } }, ctx);

    if (blocked) {
      expect(result).toEqual({ block: true, reason: "Access to this resource is beyond allowed scope" });
    } else {
      expect(result).toBeUndefined();
    }
  });


  it.each([true, false])("routes amended prompt decisions without losing user instructions: allowed=%s", async (allowed) => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockResolvedValue({ allowed, amended: "Use the public endpoint instead" });
    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    if (allowed) {
      expect(result).toBeUndefined();
      expect(pi.api.sendUserMessage).toHaveBeenCalledWith(
        "Use the public endpoint instead", { deliverAs: "steer" },
      );
    } else {
      expect(result).toEqual({ block: true, reason: expect.stringContaining("User input: Use the public endpoint instead") });
      expect(pi.api.sendUserMessage).not.toHaveBeenCalled();
    }
  });

  it("reports failed rule persistence while respecting the one-time approval", async () => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockResolvedValue({ allowed: true, error: true });
    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    expect(result).toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Failed to save permission rules, use `/permissions` to set them manually", "error",
    );
  });

  it("fails closed when the permission UI throws", async () => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockRejectedValue(new Error("UI unavailable"));
    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    expect(result).toEqual({ block: true, reason: "UI unavailable" });
  });

  it("lets a winning allow proceed without prompting", async () => {
    await writeRules({ web: { "https://example.com": true } });
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    expect(result).toBeUndefined();
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });

  it("blocks a winning deny", async () => {
    await writeRules({ web: { "https://example.com": false } });
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    expect(result).toEqual({ block: true, reason: expect.stringContaining("denied by policy rule: https://example.com") });
  });

  it.each([
    { tool: "search", prompts: 0, denied: false },
    { tool: "delete", prompts: 0, denied: true },
    { tool: "unknown", prompts: 1, denied: false },
  ])("enforces persisted MCP permissions for $tool", async ({ tool, prompts, denied }) => {
    await writeRules({ project: { mcp: { "mcp__docs__search": true, "mcp__docs__delete": false } } }, workspace.cwd);
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockResolvedValue({ allowed: true });
    permissionExtension(pi.api);

    const result = await pi.event("tool_call")({
      type: "tool_call", toolCallId: "mcp-call", toolName: `mcp__docs__${tool}`,
      input: {},
    }, ctx);

    if (denied) {
      expect(result).toEqual({ block: true, reason: expect.stringContaining("mcp__docs__delete") });
    } else {
      expect(result).toBeUndefined();
    }
    expect(ctx.ui.custom).toHaveBeenCalledTimes(prompts);
  });

  it("asks through UI for unresolved interactive requests", async () => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockResolvedValue({ allowed: true });

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    expect(result).toBeUndefined();
    expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
  });

  it("blocks .piignore paths despite explicit permission allow", async () => {
    await writeRules({ project: { file: { "secret.txt": "read" } } }, workspace.cwd);
    await writeFile(join(workspace.cwd, ".piignore"), "secret.txt\n");
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "read", input: { path: join(workspace.cwd, "secret.txt") } }, ctx);

    expect(result).toEqual({ block: true, reason: "Path blocked by .piignore rule \"secret.txt\"" });
  });

  it.each([
    { toolName: "write", input: { path: "private/file.ts", content: "test" } },
    { toolName: "patch", input: { file: "private/file.ts", edits: [] } },
  ])("guards .piignore inputs for $toolName: $input", async (event) => {
    await writeFile(join(workspace.cwd, ".piignore"), "private/\n");
    await writeRules({ project: { file: { "*": "write" } } }, workspace.cwd);
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ ...event, type: "tool_call", toolCallId: "call-1" }, ctx);

    expect(result).toEqual({ block: true, reason: 'Path blocked by .piignore rule "private/"' });
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });

  it.each([
    { pattern: "test" },
    { path: "private", pattern: "test" },
    { path: ".", glob: "private/**/*.ts", pattern: "test" },
  ])("skips permission and .piignore checks for grep input %j", async (input) => {
    await writeFile(join(workspace.cwd, ".piignore"), "private/\n");
    await writeRules({ project: { file: { "*": "deny" } } }, workspace.cwd);
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "grep", input }, ctx);

    expect(result).toBeUndefined();
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });

  it.each([
    { decision: undefined, reason: "Permission request was cancelled" },
    { decision: { allowed: false }, reason: "User rejected this tool call" },
  ])("blocks execution when prompt returns $decision", async ({ decision, reason }) => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockResolvedValue(decision);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "web_fetch", input: { url: "https://example.com" } }, ctx);

    expect(result).toEqual({ block: true, reason: expect.stringContaining(reason) });
    expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
  });

  it.each([
    { toolName: "write", input: null },
    { toolName: "bash", input: { command: 42 } },
  ])("fails closed for malformed $toolName input", async (event) => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, true);

    permissionExtension(pi.api);
    const result = await pi.event("tool_call")({ ...event, type: "tool_call", toolCallId: "call-1" } as ToolCallEvent, ctx);

    expect(result).toEqual({ block: true, reason: expect.any(String) });
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });

  it.each(["permission", "piignore"])("fails closed on malformed %s storage", async (kind) => {
    const pi = makePermissionSession(meta);
    const ctx = makePermissionContext(workspace.cwd, false);
    permissionExtension(pi.api);

    if (kind === "permission") {
      await writeFile(join(workspace.home, ".pi", "agent", "permissions.json"), "not-json");
    } else {
      await writeFile(join(workspace.cwd, ".piignore"), "!\n");
    }
    const result = await pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "read", input: { path: "file.ts" } }, ctx);

    expect(result).toEqual({ block: true, reason: expect.stringMatching(/JSON|Invalid \.piignore rule/) });
  });

  it.each(["assistant", "restricted", "yolo"] as const)("blocks malformed project rules before prompting in %s mode", async (mode) => {
    await writeFile(join(workspace.cwd, ".pi", "permissions.json"), "[]");
    const pi = makePermissionSession(meta, mode);
    const ctx = makePermissionContext(workspace.cwd, true);
    ctx.ui.custom.mockResolvedValue({ allowed: true });
    permissionExtension(pi.api);

    const result = await pi.event("tool_call")({
      type: "tool_call", toolCallId: "invalid-policy", toolName: "read", input: { path: "file.ts" },
    }, ctx);

    expect(result).toEqual({ block: true, reason: expect.stringContaining("Expected JSON object") });
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });

  it("rejects tool calls when session state is unavailable", async () => {
    const pi = recordExtension({ events: createEventBus() });
    permissionExtension(pi.api);

    await expect(pi.event("tool_call")({ type: "tool_call", toolCallId: "call-1", toolName: "read", input: { path: "file.ts" } }, makePermissionContext(workspace.cwd)))
      .rejects.toThrow("Session state is unavailable");
  });
});
