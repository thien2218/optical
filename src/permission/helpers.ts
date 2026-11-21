import type { BashCommand, FileOp, PermissionCheck, PermissiveToolName } from "./types.js";
import { PERMISSIVE_TOOLS, SUSPICIOUS_BASH_PATTERNS } from "./constants.js";
import { SCOPES } from "./constants.js";
import type { Category, DisplayRule, FileAccess, Scope } from "./types.js";
import type { AgentMode } from "../agent/types.js";
import { extractBashCommands } from "./bash.js";
import { unique } from "../utils.js";
import { resolvePermissionPath } from "./resolution.js";

function getRuleValueLabel(value: FileAccess | boolean): string {
  if (typeof value === "boolean") {
    return value ? "allowed" : "disallowed";
  }
  if (value === "read") {
    return "read only";
  }
  if (value === "write") {
    return "full access";
  }
  return value;
}

export function getScopeLabel(scope: Scope) {
  return scope !== "global" ? `[this ${scope}]` : "[across projects]";
}

export function formatRuleOptionLabel(scope: Scope, value: FileAccess | boolean): string {
  return `${getScopeLabel(scope)} ${getRuleValueLabel(value)}`;
}

export function getRulePatternPlaceholder(category: Category): string {
  if (category === "file") {
    return "Path or glob pattern (example: src/**/*.ts)";
  }
  if (category === "web") {
    return "Host or URL pattern (example: api.example.com/**)";
  }
  if (category === "mcp") {
    return "MCP server and tool (example: github:search)";
  }
  return "Command pattern (example: git * or pnpm test)";
}

export function cycleRuleScope(rule: DisplayRule) {
  const scopeIndex = SCOPES.indexOf(rule.scope);
  rule.scope = SCOPES[(scopeIndex + 1) % SCOPES.length]!;
}

export function cycleRuleValue(rule: DisplayRule) {
  if (typeof rule.value === "boolean") {
    rule.value = !rule.value;
    return;
  }
  const fileOps = ["read", "write", "deny"] as const;
  const valueIndex = fileOps.findIndex((value) => value === rule.value);
  rule.value = fileOps[(valueIndex + 1) % fileOps.length]!;
}

function getBashUncertainty(command: BashCommand): string | undefined {
  if (command.unresolved) return "Dynamic or invalid bash command";
  for (const { pattern, reason } of SUSPICIOUS_BASH_PATTERNS) {
    if (pattern.test(command.text)) return reason;
  }
}

export async function getPermissionCheck(
  cwd: string,
  sessionId: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<PermissionCheck | null> {
  if (!Object.hasOwn(PERMISSIVE_TOOLS, toolName) && !toolName.startsWith("mcp__")) return null;
  if (toolName.startsWith("mcp__")) {
    return {
      sessionId,
      toolName: toolName as `mcp__${string}`,
      category: "mcp",
      raw: toolName,
      purpose: `Call MCP operation ${toolName}`,
    };
  }

  let fileOp: FileOp = "read";
  const typedName = toolName as PermissiveToolName;
  const check: any = { sessionId, toolName: typedName, category: PERMISSIVE_TOOLS[typedName] };

  switch (typedName) {
    case "read":
    case "inspect":
      check.raw = input.path as string;
      check.purpose = `Read content from file ${check.raw}`;
      break;
    case "write":
    case "edit":
      check.raw = input.path as string;
      check.purpose = `Write content to file ${check.raw}`;
      fileOp = "write";
      break;
    case "patch":
      check.raw = input.file as string;
      check.purpose = `Write content to file ${check.raw}`;
      fileOp = "write";
      break;
    case "bash":
      check.raw = input.command as string;
      check.purpose = input.purpose as string;
      break;
    case "web_fetch":
      check.raw = input.url as string;
      check.purpose = `Fetch content from URL ${input.url}`;
      break;
    case "read_mcp_resource":
      check.raw = `${toolName}:${input.server as string}`;
      check.purpose = `Call MCP operation ${check.raw}`;
      break;
  }

  if (check.category === "bash") {
    const commands = extractBashCommands(check.raw);
    const uncertainty = commands.map(getBashUncertainty).filter(Boolean);
    check.unresolved = commands.map(({ text }) => text);
    check.uncertainty = unique(uncertainty).join("; ") || undefined;
  } else if (check.category === "file") {
    const { absolute, relative } = await resolvePermissionPath(check.raw, cwd);
    check.operation = fileOp;
    check.absolute = absolute;
    check.relative = relative;
  }

  return check as PermissionCheck;
}

export function cycleMode(mode: AgentMode): AgentMode {
  switch (mode) {
    case "assistant":
      return "yolo";
    case "yolo":
      return "restricted";
    case "restricted":
      return "assistant";
  }
}

export function mapToRules(
  patterns: string[],
  category: Category,
  allowed: boolean,
): Map<string, FileAccess | boolean> {
  const map = new Map<string, FileAccess | boolean>();
  for (const pattern of patterns) {
    if (category === "file") {
      const operation = pattern.startsWith("write:") ? "write" : "read";
      const path = pattern.slice(pattern.indexOf(":") + 1);
      map.set(path, allowed ? operation : "deny");
    } else {
      map.set(pattern, allowed);
    }
  }
  return map;
}
