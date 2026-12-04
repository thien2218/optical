import type {
  AgentSession,
  AgentSessionEvent,
  ContextUsage,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentMeta } from "../agent/types.js";
import type { AppState } from "../state.js";

type SubsessionStatus = "done" | "aborted" | "error";

export interface Cost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface SubsessionUsage {
  input: number;
  output: number;
  toolCalls: number;
  cost: Cost;
}

export interface SubsessionSnapshot {
  id: string;
  status: "running" | SubsessionStatus;
  toolsUsed: string[];
  usage: SubsessionUsage;
  contextUsage?: ContextUsage;
  activity?: string;
}

export interface SubsessionResult {
  id?: string;
  status: SubsessionStatus;
  output: string;
  usage: SubsessionUsage;
  toolCounts: Record<string, number>;
}

export interface RuntimeConfig {
  agent: string;
  meta: AgentMeta;
  systemPrompt: string;
}

export interface SubsessionRequest {
  ctx: ExtensionContext;
  state: AppState;
  agent: string;
  id?: string;
  signal?: AbortSignal;
  name?: string;
  ui?: ExtensionUIContext;
  onMessages?: (messages: AgentSession["messages"]) => void;
  onEvent?: (event: AgentSessionEvent) => void;
  onSnapshot: (snapshot: SubsessionSnapshot) => void;
}

export interface StoredSubsessions {
  [id: string]: {
    agent: string;
    pid: string;
    title: string;
    usage: SubsessionUsage;
    name?: string;
    status?: SubsessionResult["status"];
  };
}

export interface Subsession {
  pid: string;
  name?: string;
  title: string;
  result: SubsessionResult;
  runtime: RuntimeConfig;
  exec(input: string, signal?: AbortSignal): Promise<void>;
  steer(input: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface ExecuteTurnRequest {
  input: string;
  session: AgentSession;
  usage: SubsessionUsage;
  onEvent?: (event: AgentSessionEvent) => void;
  signal?: AbortSignal;
  onSnapshot: (snapshot: SubsessionSnapshot) => void;
}

export interface CreateSubsessionParams {
  pid: string;
  name?: string;
  onEvent?: (event: AgentSessionEvent) => void;
  cwd: string;
  title: string;
  result: SubsessionResult;
  runtime: RuntimeConfig;
  session?: AgentSession;
  onSnapshot: (snapshot: SubsessionSnapshot) => void;
}
