import { describe, expect, it } from "vitest";
import { findAnchor, findRange } from "../../../src/optimizer/mover/match.js";

function rangeText(content: string, start: string, end?: string) {
  const span = findRange(content, start, end, "edit");
  return content.slice(span.start, span.end);
}

function anchorText(content: string, anchor: string) {
  const span = findAnchor(content, anchor, "edit.afterText");
  return content.slice(span.start, span.end);
}

describe("range matching", () => {
  it("selects only startText when endText is omitted", () => {
    expect(rangeText("before[body]after", "[body]")).toBe("[body]");
  });

  it.each([
    { content: "before[body]after", start: "[", end: "]", selected: "[body]" },
    { content: "ab", start: "a", end: "b", selected: "ab" },
    { content: "[one]tail]", start: "[", end: "]", selected: "[one]" },
    { content: "abc-tail-bc!", start: "abc", end: "bc", selected: "abc-tail-bc" },
    { content: "END[one—two-END", start: "[", end: "-", selected: "[one—" },
  ])("pairs a unique start with the first end after it in '$content'", ({ content, start, end, selected }) => {
    expect(rangeText(content, start, end)).toBe(selected);
  });

  it.each([
    { content: "[one[two]tail[", start: "[", end: "]", selected: "[two]" },
    { content: "ab-midabc-tail", start: "ab", end: "bc", selected: "ab-midabc" },
    { content: "start-one-start—two-start-END!", start: "start-", end: "END", selected: "start-END" },
    { content: "start-one-start—two-END!", start: "start-", end: "END", selected: "start—two-END" },
  ])("pairs a unique end with the nearest start before it in '$content'", ({ content, start, end, selected }) => {
    expect(rangeText(content, start, end)).toBe(selected);
  });

  it("returns original text when anchors differ in line endings, quotes and trailing whitespace", () => {
    const content = "﻿'start'\nold\r\n‘start’  \r\nbody\r\nEND尾";

    expect(rangeText(content, "'start'\n", "END")).toBe("‘start’  \r\nbody\r\nEND");
  });

  it("matches a whitespace-only range exactly", () => {
    expect(rangeText("prefix body\tend", " ", "\t")).toBe(" body\t");
  });

  it.each([
    { content: "[one][two]", start: "[", end: "]", error: "Neither edit.startText nor edit.endText is unique; extend either until match is unique" },
    { content: "start-one-start-END— END-", start: "start-", end: "END-", error: "Neither edit.startText nor edit.endText is unique" },
    { content: "a|z", start: "|", end: "|", error: "No occurrence of edit.endText found after edit.startText" },
    { content: "END[start[tail", start: "[", end: "END", error: "No occurrence of edit.startText found before edit.endText" },
    { content: "ababc", start: "ab", end: "babc", error: "No occurrence of edit.startText found before edit.endText" },
    { content: "before[body]after", start: "missing", end: "]", error: "No occurrence of edit.startText found" },
    { content: "before[body]after", start: "[", end: "missing", error: "No occurrence of edit.endText found" },
    { content: "before[body]after", start: "", end: "]", error: "edit.startText must not be empty" },
    { content: "before[body]after", start: "[", end: "", error: "edit.endText must not be empty" },
    { content: "[body][body]", start: "[body]", end: undefined, error: "More than one occurrence of edit.startText found" },
    { content: "before[body]after", start: "missing", end: undefined, error: "No occurrence of edit.startText found" },
    { content: "before[body]after", start: "", end: undefined, error: "edit.startText must not be empty" },
  ])("rejects '$start'…'$end' in '$content'", ({ content, start, end, error }) => {
    expect(() => findRange(content, start, end, "edit")).toThrow(error);
  });
});

describe("anchor matching", () => {
  it("returns the span of a unique literal anchor with an exclusive end", () => {
    expect(findAnchor(".*[body]", ".*", "edit.afterText")).toEqual({ start: 0, end: 2 });
  });

  it("returns original text when the anchor differs in line endings, quotes and trailing whitespace", () => {
    expect(anchorText("intro\r\n‘start’  \r\nnext", "'start'\n")).toBe("‘start’  \r\n");
  });

  it("matches a whitespace-only anchor exactly", () => {
    expect(findAnchor("prefix body\tend", " ", "edit.afterText")).toEqual({ start: 6, end: 7 });
  });

  it.each([
    { content: "target target", anchor: "target", error: "More than one occurrence of edit.afterText found; extend until match is unique" },
    { content: "target— target-", anchor: "target-", error: "More than one occurrence of edit.afterText found" },
    { content: "aaa", anchor: "aa", error: "More than one occurrence of edit.afterText found" },
    { content: "before[body]after", anchor: "missing", error: "No occurrence of edit.afterText found" },
    { content: "before[body]after", anchor: "", error: "edit.afterText must not be empty" },
  ])("rejects '$anchor' in '$content'", ({ content, anchor, error }) => {
    expect(() => findAnchor(content, anchor, "edit.afterText")).toThrow(error);
  });
});
