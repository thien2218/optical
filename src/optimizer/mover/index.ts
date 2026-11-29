import { isUtf8 } from "node:buffer";
import { readFile, stat, writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import {
  defineTool,
  generateDiffString,
  renderDiff,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { normalizeToolPath, renderCallText } from "../../utils.js";
import { findAnchor, findRange } from "./match.js";

type MoveDiff = { file: string; diff: string };

function displayText(text: string) {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function displayPath(path: unknown) {
  return typeof path === "string" ? displayText(path).replace(/\n/g, "\\n") : "";
}

function withLocks<Result>(paths: string[], work: () => Promise<Result>): Promise<Result> {
  const [head, ...tail] = paths;
  return head ? withFileMutationQueue(head, () => withLocks(tail, work)) : work();
}

const move = defineTool({
  name: "move",
  label: "move",
  description:
    "Move block of text within or across files using boundary anchors instead of reproducing it. Start or end text must be unique.",
  parameters: Type.Object({
    source: Type.Object({
      file: Type.String({ description: "Existing source file, relative to cwd or absolute" }),
      startText: Type.String({
        description: "Literal start of moved block, inclusive",
        minLength: 1,
      }),
      endText: Type.String({ description: "Literal end of moved block, inclusive", minLength: 1 }),
    }),
    dest: Type.Object({
      file: Type.String({ description: "Existing destination file; may be the source file" }),
      afterText: Type.String({
        description: "Unique literal anchor to insert block as-is immediately after",
        minLength: 1,
      }),
    }),
    duplicate: Type.Optional(Type.Boolean({ description: "Copy the block instead of moving it" })),
  }),
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    signal?.throwIfAborted();
    const source = normalizeToolPath(params.source.file, ctx.cwd);
    const dest = normalizeToolPath(params.dest.file, ctx.cwd);

    const files = new Set([source, dest]);
    return withLocks([...files].sort(), async () => {
      signal?.throwIfAborted();
      if (source !== dest) {
        const [sourceStat, destStat] = await Promise.all([stat(source), stat(dest)]);
        if (sourceStat.dev === destStat.dev && sourceStat.ino === destStat.ino) {
          throw new Error(
            "Source and destination are hard links to the same file; use one path for both",
          );
        }
      }

      const sourceBytes = await readFile(source);
      const destBytes = source === dest ? sourceBytes : await readFile(dest);
      if (!isUtf8(sourceBytes) || !isUtf8(destBytes)) {
        throw new Error("move requires UTF-8 text files");
      }

      const original = sourceBytes.toString("utf8");
      const destination = destBytes.toString("utf8");
      const range = findRange(original, params.source.startText, params.source.endText, "source");
      const insertion = findAnchor(destination, params.dest.afterText, "dest.afterText").end;
      const block = original.slice(range.start, range.end);
      const changes = new Map<string, { before: string; after: string }>();

      if (source === dest) {
        let content = original;
        let position = insertion;
        if (!params.duplicate) {
          if (insertion > range.start && insertion < range.end) {
            throw new Error("Cannot cut a block into itself");
          }
          content = original.slice(0, range.start) + original.slice(range.end);
          if (insertion >= range.end) position -= range.end - range.start;
        }
        changes.set(source, {
          before: original,
          after: content.slice(0, position) + block + content.slice(position),
        });
      } else {
        changes.set(dest, {
          before: destination,
          after: destination.slice(0, insertion) + block + destination.slice(insertion),
        });
        if (!params.duplicate) {
          changes.set(source, {
            before: original,
            after: original.slice(0, range.start) + original.slice(range.end),
          });
        }
      }

      const diffs: MoveDiff[] = [];
      for (const file of files) {
        const change = changes.get(file);
        if (!change) continue;
        const { diff } = generateDiffString(displayText(change.before), displayText(change.after), 3);
        if (diff) diffs.push({ file: file === source ? params.source.file : params.dest.file, diff });
      }

      signal?.throwIfAborted();
      const attempted: string[] = [];
      try {
        // Finish the write window even if cancelled, so rollback cannot race writes.
        for (const [file, change] of changes) {
          attempted.push(file);
          await writeFile(file, change.after, "utf8");
        }
      } catch (error) {
        const failed: string[] = [];
        for (const file of attempted.reverse()) {
          try {
            await writeFile(file, changes.get(file)!.before, "utf8");
          } catch {
            failed.push(file);
          }
        }
        if (failed.length)
          throw new Error(`move failed; could not restore: ${failed.join(", ")}`, { cause: error });
        throw error;
      }

      return {
        content: [
          {
            type: "text",
            text: `Successfully ${params.duplicate ? "duplicated" : "moved"} block.`,
          },
        ],
        details: { diffs },
      };
    });
  },
  renderCall(args, theme, { isPartial }) {
    const source = displayPath(args?.source?.file);
    const dest = displayPath(args?.dest?.file);
    let header = theme.fg("toolTitle", "move");
    if (source) header += ` ${theme.fg("accent", source)}`;
    if (dest) header += ` → ${theme.fg("accent", dest)}`;
    return renderCallText(header, isPartial);
  },
  renderResult(result, _options, theme, { isError }) {
    const { diffs = [] } = (result.details ?? {}) as { diffs?: MoveDiff[] };
    if (!isError && diffs.length) {
      const hunks = diffs.map(
        ({ file, diff }) => `${theme.fg("toolTitle", displayPath(file))}\n${renderDiff(diff)}`,
      );
      return new Text(hunks.join("\n\n"), 0, 0);
    }
    const output = result.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    return new Text(theme.fg(isError ? "error" : "toolOutput", displayText(output)), 0, 0);
  },
});

export default move;
