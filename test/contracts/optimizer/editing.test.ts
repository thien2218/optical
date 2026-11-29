import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import optimizer from "../../../src/optimizer/index.js";
import { recordExtension } from "../../helpers/extension.js";

function setup(name: "patch" | "move") {
  const extension = recordExtension();
  optimizer(extension.api);
  const tool = extension.tool(name);
  return { tool, accepts: (input: unknown) => Value.Check(tool.parameters, input) };
}

describe("patch registration", () => {
  const range = { startText: "[", endText: "]", replacement: "" };
  const insertion = { afterText: "anchor", insert: "text" };

  it("accepts range and insertion edits in one call", () => {
    const { tool, accepts } = setup("patch");

    expect(tool.name).toBe("patch");
    expect(accepts({ file: "file", edits: [range, insertion] })).toBe(true);
  });

  it.each([
    { reason: "no edits", edits: [] },
    { reason: "an edit mixing range and insertion keys", edits: [{ ...range, ...insertion }] },
    { reason: "a range without replacement", edits: [{ startText: "[", endText: "]" }] },
    { reason: "an insertion without text", edits: [{ afterText: "anchor" }] },
    { reason: "an empty start anchor", edits: [{ ...range, startText: "" }] },
    { reason: "an empty end anchor", edits: [{ ...range, endText: "" }] },
    { reason: "an empty insertion anchor", edits: [{ ...insertion, afterText: "" }] },
  ])("rejects $reason", ({ edits }) => {
    expect(setup("patch").accepts({ file: "file", edits })).toBe(false);
  });
});

describe("move registration", () => {
  const source = { file: "source", startText: "[", endText: "]" };
  const dest = { file: "dest", afterText: "anchor" };

  it.each([{ source, dest }, { source, dest, duplicate: true }])("accepts a block with an optional duplicate flag", (input) => {
    const { tool, accepts } = setup("move");

    expect(tool.name).toBe("move");
    expect(accepts(input)).toBe(true);
  });

  it.each([
    { reason: "an empty start anchor", input: { source: { ...source, startText: "" }, dest } },
    { reason: "an empty end anchor", input: { source: { ...source, endText: "" }, dest } },
    { reason: "an empty destination anchor", input: { source, dest: { ...dest, afterText: "" } } },
    { reason: "a missing destination", input: { source } },
  ])("rejects $reason", ({ input }) => {
    expect(setup("move").accepts(input)).toBe(false);
  });
});
