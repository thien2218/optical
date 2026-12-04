import {
  getMarkdownTheme,
  type AgentSession,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Input,
  Markdown,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type OverlayHandle,
  type TUI,
} from "@earendil-works/pi-tui";
import { SubagentManager, type SubagentEntry } from "./manager.js";

export const SUBAGENT_SHORTCUT = "ctrl+alt+s";

function singleLine(text: string) {
  return stripTerminalSequences(text).replace(/\s+/g, " ").trim();
}

function duration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

function statusText(entry: SubagentEntry, now: number) {
  if (entry.prompts?.waiting) return "waiting · input needed";
  if (entry.status === "running")
    return `active · ${entry.activity} ${duration(now - entry.activityAt)}`;
  return entry.status === "done" ? "completed" : entry.status;
}

export function renderSubagentWidget(
  entries: SubagentEntry[],
  width: number,
  theme: Theme,
  selected?: SubagentEntry,
  limit = 5,
): string[] {
  const visible = entries.filter((entry) => !entry.dismissed);
  if (!visible.length || width < 2) return [];
  const running = visible.filter((entry) => entry.run).length;
  const inner = Math.max(0, width - 2);
  const title = `─ subagents ${"─".repeat(Math.max(1, inner - 25))} ${running} running `;
  const lines = [`╭${truncateToWidth(title, inner, "", true)}╮`];
  const now = Date.now();
  // Prefer live children while keeping completed transcripts reachable through the picker.
  const ordered = [
    ...visible.filter((entry) => entry.run),
    ...visible.filter((entry) => !entry.run),
  ];
  const shown = ordered.slice(0, Math.max(1, limit));
  if (selected && visible.includes(selected) && !shown.includes(selected))
    shown[shown.length - 1] = selected;
  for (const entry of shown) {
    const elapsed = duration((entry.finished ?? now) - entry.started);
    const left = ` ${entry === selected ? "›" : " "} ${elapsed}  ${singleLine(entry.name)} `;
    const right = ` ${statusText(entry, now)} `;
    const leftWidth = Math.max(0, inner - visibleWidth(right));
    const content =
      leftWidth >= 10 ? truncateToWidth(left, leftWidth, "…", true) + right : `${left}${right}`;
    lines.push(`│${truncateToWidth(content, inner, "…", true)}│`);
  }
  const hidden = visible.length - shown.length;
  const hint =
    hidden > 0
      ? `─ +${hidden} more · ${SUBAGENT_SHORTCUT} sessions `
      : `─ ${SUBAGENT_SHORTCUT} sessions `;
  lines.push(`╰${truncateToWidth(hint, inner, "", true)}╯`);
  return lines.map((line) => theme.fg("accent", line));
}

function transcript(messages: AgentSession["messages"]) {
  return messages
    .flatMap((message) => {
      if (!("content" in message)) return [];
      const content =
        typeof message.content === "string"
          ? message.content
          : message.content
              .map((part) => {
                if (part.type === "text") return part.text;
                if (part.type === "toolCall")
                  return `**${part.name}**\n\n\`\`\`json\n${JSON.stringify(part.arguments, null, 2)}\n\`\`\``;
                if (part.type === "image") return "[image]";
                return "";
              })
              .filter(Boolean)
              .join("\n\n");
      if (!content) return [];
      const role = message.role === "toolResult" ? `tool: ${message.toolName}` : message.role;
      return [`### ${role}\n\n${content}`];
    })
    .join("\n\n---\n\n");
}

export class SubagentView implements Component, Focusable {
  readonly capturesViewportInput = true;
  private readonly input = new Input({ prompt: "> ", placeholder: "Message this subagent…" });
  private readonly markdown = new Markdown("", 0, 0, getMarkdownTheme());
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private selected?: SubagentEntry;
  private picking = true;
  private cursor = 0;
  private revision = -1;
  private viewportHeight = 1;
  private lineCount = 0;
  private error = "";
  private busy = false;
  private closed = false;
  private hasFocus = false;
  private overlay?: OverlayHandle;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly ctx: ExtensionContext,
    private readonly manager: SubagentManager,
    private readonly done: () => void,
    selected?: SubagentEntry,
  ) {
    this.unsubscribe = manager.subscribe(() => tui.requestRender());
    this.timer = setInterval(() => tui.requestRender(), 1000);
    this.timer.unref();
    this.input.onSubmit = (text) => {
      void this.send(text);
    };
    if (selected) this.select(selected);
  }

  get focused() {
    return this.hasFocus;
  }

  setOverlay(handle: OverlayHandle) {
    this.overlay = handle;
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.input.focused = value && !this.picking;
  }

  invalidate() {
    this.markdown.invalidate();
    this.input.invalidate();
  }

  dispose() {
    this.closed = true;
    this.saveDraft();
    this.unsubscribe();
    clearInterval(this.timer);
  }

  handleInput(data: string) {
    if (matchesKey(data, "escape")) {
      this.saveDraft();
      this.done();
      return;
    }
    if (matchesKey(data, SUBAGENT_SHORTCUT) || (!this.picking && matchesKey(data, "tab"))) {
      this.saveDraft();
      if (this.picking && !this.selected) {
        this.done();
        return;
      }
      this.picking = !this.picking;
      this.focused = this.hasFocus;
    } else if (this.picking) {
      const entries = this.visibleEntries;
      if (matchesKey(data, "up")) this.cursor = Math.max(0, this.cursor - 1);
      else if (matchesKey(data, "down")) this.cursor = Math.min(entries.length, this.cursor + 1);
      else if (matchesKey(data, "enter")) {
        const entry = entries[this.cursor - 1];
        if (entry) this.select(entry);
        else this.done();
      } else if (matchesKey(data, "delete")) {
        const entry = entries[this.cursor - 1];
        if (entry) this.manager.dismiss(entry);
        this.cursor = Math.min(this.cursor, this.visibleEntries.length);
      }
    } else if (matchesKey(data, "ctrl+o")) {
      void this.selected?.prompts?.open((hidden) => {
        if (!this.closed) this.overlay?.setHidden(hidden);
      });
    } else if (matchesKey(data, "ctrl+x")) {
      if (this.selected) this.manager.stop(this.selected);
    } else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      const entry = this.selected;
      if (entry) {
        const maximum = Math.max(0, this.lineCount - this.viewportHeight);
        const offset = entry.scroll ?? maximum;
        const delta = Math.max(1, this.viewportHeight - 1) * (matchesKey(data, "pageUp") ? -1 : 1);
        const next = Math.max(0, Math.min(maximum, offset + delta));
        entry.scroll = next === maximum ? undefined : next;
      }
    } else if (!this.picking) {
      this.input.handleInput(data);
      this.saveDraft();
    }
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const height = Math.max(1, this.tui.terminal.rows);
    const lines =
      height >= 10
        ? renderSubagentWidget(
            this.manager.entries,
            width,
            this.theme,
            this.selected,
            Math.min(3, Math.floor(height / 6)),
          )
        : [];
    if (this.picking) {
      const entries = this.visibleEntries;
      this.cursor = Math.min(this.cursor, entries.length);
      lines.push(this.theme.bold("sessions"));
      const rows = [
        "main session",
        ...entries.map(
          (entry) =>
            `${singleLine(entry.name)} · ${statusText(entry, Date.now())} · ${singleLine(entry.task)}`,
        ),
      ];
      const available = Math.max(1, height - lines.length - 2);
      const start = Math.max(0, this.cursor - available + 1);
      for (let index = start; index < Math.min(rows.length, start + available); index += 1) {
        lines.push(`${index === this.cursor ? "›" : " "} ${rows[index]}`);
      }
      while (lines.length < height - 1) lines.push("");
      lines.push(
        this.theme.fg("dim", "↑/↓ select · enter open · delete dismiss completed · esc main"),
      );
    } else if (this.selected) {
      const entry = this.selected;
      lines.push(this.theme.bold(`${singleLine(entry.name)} / ${singleLine(entry.task)}`));
      if (this.revision !== entry.revision) {
        const history = transcript(entry.messages);
        const failure = entry.status === "error" ? `\n\n### error\n\n${entry.output}` : "";
        this.markdown.setText((history || entry.output || "Waiting for output…") + failure);
        this.revision = entry.revision;
      }
      const content = this.markdown.render(width);
      this.lineCount = content.length;
      const footer = [
        this.theme.fg(
          "dim",
          `status=${statusText(entry, Date.now())} · cost=$${entry.usage.cost.total.toFixed(4)}`,
        ),
        ...(this.error ? [this.theme.fg("error", singleLine(this.error))] : []),
        ...(entry.prompts?.waiting
          ? [this.theme.fg("warning", "Input needed: ctrl+o opens this subagent's prompt")]
          : []),
        this.theme.fg("dim", "tab sessions · esc main · pgup/pgdn scroll · ctrl+x stop"),
        ...this.input.render(width),
      ];
      const chromeBudget = Math.max(0, height - footer.length);
      if (lines.length > chromeBudget) lines.splice(0, lines.length - chromeBudget);
      this.viewportHeight = Math.max(0, height - lines.length - footer.length);
      const maximum = Math.max(0, content.length - this.viewportHeight);
      const start = Math.min(entry.scroll ?? maximum, maximum);
      lines.push(...content.slice(start, start + this.viewportHeight));
      while (lines.length < height - footer.length) lines.push("");
      lines.push(...footer.slice(-height));
    }
    while (lines.length < height) lines.push("");
    return lines.slice(0, height).map((line) => truncateToWidth(line, width, "", true));
  }

  private get visibleEntries() {
    return this.manager.entries.filter((entry) => !entry.dismissed);
  }

  private saveDraft() {
    if (this.selected && !this.picking) this.selected.draft = this.input.getValue();
  }

  private select(entry: SubagentEntry) {
    this.saveDraft();
    this.selected = entry;
    this.picking = false;
    entry.dismissed = false;
    this.cursor = this.visibleEntries.indexOf(entry) + 1;
    this.input.setValue(entry.draft);
    this.focused = this.hasFocus;
    this.revision = -1;
    this.error = "";
    void this.manager.load(this.ctx, entry).catch((error) => {
      this.error = error instanceof Error ? error.message : String(error);
      if (!this.closed) this.tui.requestRender();
    });
  }

  private async send(text: string) {
    const entry = this.selected;
    if (!entry || !text.trim() || this.busy) return;
    if (!entry.id || entry.status === "starting") {
      this.error = "Subagent is still starting";
      return;
    }
    this.busy = true;
    this.error = "";
    entry.draft = "";
    this.input.setValue("");
    try {
      await this.manager.start(this.ctx, { id: entry.id, agent: entry.agent, task: text });
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      if (!entry.draft) {
        entry.draft = text;
        if (this.selected === entry) this.input.setValue(text);
      }
    } finally {
      this.busy = false;
      if (!this.closed) this.tui.requestRender();
    }
  }
}
