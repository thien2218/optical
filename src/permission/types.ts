import type { FormField } from "../ui/components/form-field.js";
import { SCOPES, PERMISSIVE_TOOLS } from "./constants.js";

export type FileOp = "read" | "write";
export type PermissiveToolName = keyof typeof PERMISSIVE_TOOLS;
export type Scope = (typeof SCOPES)[number];
export type Category = (typeof PERMISSIVE_TOOLS)[PermissiveToolName];
export type FileAccess = FileOp | "deny";

interface CheckBase {
  sessionId: string;
  toolName: PermissiveToolName | `mcp__${string}`;
  category: Category;
  raw: string;
  purpose: string;
  uncertainty?: string;
}

interface BashCheck extends CheckBase {
  toolName: "bash";
  category: "bash";
  unresolved: string[];
}

interface OtherCheck extends CheckBase {
  toolName: "web_fetch" | `mcp__${string}` | "read_mcp_resource";
  category: "web" | "mcp";
}

export interface FileCheck extends CheckBase {
  toolName: "read" | "write" | "edit" | "patch";
  category: "file";
  operation: FileOp;
  relative: string;
  absolute: string;
}

export type PermissionCheck = FileCheck | BashCheck | OtherCheck;

export interface PermissionRule {
  file?: Record<string, FileAccess>;
  web?: Record<string, boolean>;
  bash?: Record<string, boolean>;
  mcp?: Record<string, boolean>;
}

export interface PromptDecision {
  allowed: boolean;
  error?: true;
  amended?: string;
}

export interface DisplayRule {
  category: Category;
  pattern: string;
  value: FileAccess | boolean;
  scope: Scope;
}

export type GroupedDisplayRules = {
  file: DisplayRule[];
  web: DisplayRule[];
  bash: DisplayRule[];
  mcp: DisplayRule[];
};

export type PromptOptions = {
  label: string;
  value: PromptDecision;
  persists: boolean;
  separator: string;
  defaultText?: string;
};

export interface BashCommand {
  text: string;
  unresolved: boolean;
}

export interface RuleOptionEntry {
  rule: DisplayRule;
  option: FormField;
  deleted: boolean;
}
