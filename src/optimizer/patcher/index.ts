import { isUtf8 } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import {
  defineTool,
  generateDiffString,
  renderDiff,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isRecord, normalizeToolPath, renderCallText } from "../../utils.js";
import { findAnchor, findRange } from "../mover/match.js";

const DESCRIPTION = [
  "Edit existing file using boundary anchors instead of reproducing full old text.",
  "Use { startText, replacement } to replace literal text; add endText to extend range. Empty replacement deletes selection.",
  "Use { afterText, insert } to insert immediately after anchor; don't re-emit surrounding text.",
  "",
  "Anchors:",
  "- Literal file text. Keep minimal; extend only to disambiguate",
  "- Without endText: startText must be unique; range is startText only",
  "- With endText: non-overlapping anchors; at least one unique. Unique start pairs with next end; otherwise unique end pairs with previous start",
  "- Insertion: afterText must be unique",
  "- All edits match original file. No overlapping ranges, interior insertions, or same-position insertions",
  "- Replacement and insertion written verbatim. Include needed newlines and indentation",
  "",
  "Example:",
  "```json",
  "{",
  '  "file": "src/app.ts",',
  '  "edits": [',
  '    { "startText": "function greet() {", "endText": "\\n}", "replacement": "function greet() {\\n  return \\"Hello, world!\\";\\n}" },',
  '    { "afterText": "// Helpers\\n", "insert": "const enabled = true;\\n" }',
  "  ]",
  "}",
  "```",
].join("\n");

function displayText(text: string) {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const patch = defineTool({
  name: "patch",
  label: "patch",
  description: DESCRIPTION,
  parameters: Type.Object({
    file: Type.String({ description: "Existing file, relative to cwd or absolute" }),
    edits: Type.Array(
      Type.Union([
        Type.Object(
          {
            startText: Type.String({
              description: "Literal start anchor of replaced range, inclusive",
              minLength: 1,
            }),
            endText: Type.Optional(
              Type.String({
                description: "Literal end anchor of replaced range, inclusive",
                minLength: 1,
              }),
            ),
            replacement: Type.String({ description: "Replacement text; empty deletes the range" }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            afterText: Type.String({
              description: "Unique literal anchor to append text",
              minLength: 1,
            }),
            insert: Type.String({ description: "Text to insert verbatim" }),
          },
          { additionalProperties: false },
        ),
      ]),
      { minItems: 1 },
    ),
  }),
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    if (!params.edits.length) throw new Error("patch requires at least one edit");
    signal?.throwIfAborted();
    const file = normalizeToolPath(params.file, ctx.cwd);

    return withFileMutationQueue(file, async () => {
      signal?.throwIfAborted();
      const bytes = await readFile(file);
      if (!isUtf8(bytes)) throw new Error("patch requires a UTF-8 text file");

      const original = bytes.toString("utf8");
      const changes = params.edits
        .map((edit, index) => {
          const label = `edits[${index}]`;
          if ("afterText" in edit) {
            const position = findAnchor(original, edit.afterText, `${label}.afterText`).end;
            return { start: position, end: position, text: edit.insert };
          }
          const range = findRange(original, edit.startText, edit.endText, label);
          return { ...range, text: edit.replacement };
        })
        .sort((left, right) => left.start - right.start || left.end - right.end);

      for (let index = 1; index < changes.length; index++) {
        const previous = changes[index - 1]!;
        const current = changes[index]!;
        if (previous.end > current.start) {
          throw new Error("Edits overlap: replacement ranges and interior insertions conflict");
        }
        if (
          previous.start === previous.end &&
          current.start === current.end &&
          previous.start === current.start
        ) {
          throw new Error("Insertions at the same position conflict");
        }
      }

      let updated = "";
      let offset = 0;
      for (const change of changes) {
        updated += original.slice(offset, change.start) + change.text;
        offset = change.end;
      }
      updated += original.slice(offset);

      const { diff } = generateDiffString(displayText(original), displayText(updated), 3);
      signal?.throwIfAborted();
      // Complete writing or restoration under the queue even if cancelled.
      try {
        await writeFile(file, updated, "utf8");
      } catch (error) {
        try {
          await writeFile(file, bytes);
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            `patch failed; could not restore: ${file}`,
          );
        }
        throw error;
      }

      return {
        content: [{ type: "text", text: `Successfully patched ${params.file}.` }],
        details: { diff },
      };
    });
  },
  renderCall(args, theme, { isPartial }) {
    const title = theme.fg("toolTitle", "patch");
    const file = typeof args?.file === "string" ? displayText(args.file).replace(/\n/g, "\\n") : "";
    return renderCallText(file ? `${title} ${theme.fg("accent", file)}` : title, isPartial);
  },
  renderResult(result, _options, theme, { isError }) {
    const diff = isRecord(result.details) ? result.details.diff : undefined;
    if (!isError && typeof diff === "string" && diff) {
      return new Text(renderDiff(diff), 0, 0);
    }
    const output = result.content
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    return new Text(theme.fg(isError ? "error" : "toolOutput", displayText(output)), 0, 0);
  },
});

export default patch;
