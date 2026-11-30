import { readFile, symlink, writeFile } from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { join } from "node:path";
import { initTheme, withFileMutationQueue, type ExtensionToolContext, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import patch from "../../../src/optimizer/patcher/index.js";
import type { ToolInput } from "../../helpers/extension.js";
import { createWorkspace } from "../../helpers/workspace.js";

type PatchInput = ToolInput<typeof patch>;

const theme = { fg: (_color: string, text: string) => text } as Theme;

function renderedText(component: Component) {
  return component.render(80).map((line) => stripTerminalSequences(line).trimEnd()).join("\n").trimEnd();
}

beforeAll(() => {
  initTheme("dark", false);
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, writeFile: vi.fn(original.writeFile) };
});

beforeEach(async () => {
  const actual = await vi.importActual<typeof filesystem>("node:fs/promises");
  vi.mocked(filesystem.writeFile).mockReset().mockImplementation(actual.writeFile);
});

async function setup(original = "before[body]after") {
  const workspace = await createWorkspace({ prefix: "surgent-patcher-" });
  const file = join(workspace.cwd, "file");
  await writeFile(file, original);
  return {
    cwd: workspace.cwd,
    file,
    run: (edits: PatchInput["edits"], path = "file", signal?: AbortSignal) =>
      patch.execute("patch-test", { file: path, edits }, signal, undefined, { cwd: workspace.cwd } as ExtensionToolContext),
    contents: () => readFile(file, "utf8"),
  };
}

describe("patch tool", () => {
  it.each([
    { replacement: "new", expected: "beforenewafter" },
    { replacement: "", expected: "beforeafter" },
  ])("replaces only startText without endText: '$replacement'", async ({ replacement, expected }) => {
    const fixture = await setup();

    await fixture.run([{ startText: "[body]", replacement }]);

    expect(await fixture.contents()).toBe(expected);
  });

  it.each([false, true])("shows only the target file in the call (partial: %s)", (isPartial) => {
    const args = { file: "src/file.txt", edits: [{ afterText: "anchor", insert: "inserted text" }] };
    const context = { isPartial, expanded: true } as Parameters<NonNullable<typeof patch.renderCall>>[2];

    expect(renderedText(patch.renderCall!(args, theme, context))).toBe("patch src/file.txt");
  });

  it("renders the applied hunks without unrelated file contents", async () => {
    const middle = Array.from({ length: 12 }, (_, index) => `context ${index}`);
    const fixture = await setup(["[first]", ...middle, "[last]"].join("\r\n"));
    const result = await fixture.run([
      { startText: "[fir", endText: "st]", replacement: "first change" },
      { startText: "[la", endText: "st]", replacement: "last change" },
    ]);

    const context = { isError: false } as Parameters<NonNullable<typeof patch.renderResult>>[3];
    const output = renderedText(patch.renderResult!(result, { expanded: false, isPartial: false }, theme, context));

    expect(output).toMatch(/^-\s*1 \[first\]$/m);
    expect(output).toMatch(/^\+\s*1 first change$/m);
    expect(output).toMatch(/^-14 \[last\]$/m);
    expect(output).toMatch(/^\+14 last change$/m);
    expect(output).not.toContain("context 6");
  });

  it("keeps patch errors visible when there is no diff", () => {
    const result = { content: [{ type: "text" as const, text: "Edits overlap" }], details: undefined };
    const context = { isError: true } as Parameters<NonNullable<typeof patch.renderResult>>[3];

    expect(renderedText(patch.renderResult!(result, { expanded: false, isPartial: false }, theme, context)))
      .toBe("Edits overlap");
  });

  it.each([
    { text: "new", expected: "beforenewafter" },
    { text: "", expected: "beforeafter" },
  ])("replaces the inclusive range with '$text'", async ({ text, expected }) => {
    const fixture = await setup();

    const result = await fixture.run([{ startText: "[", endText: "]", replacement: text }]);

    expect(await fixture.contents()).toBe(expected);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Successfully") });
  });

  it("inserts verbatim after a unique literal anchor without adding formatting", async () => {
    const fixture = await setup(".*[body]after");

    await fixture.run([{ afterText: ".*", insert: "\tinsert\r\n" }], "@file");

    expect(await fixture.contents()).toBe(".*\tinsert\r\n[body]after");
  });

  it("matches every edit against the original file regardless of input order", async () => {
    const fixture = await setup("a[old]b<old>c");

    await fixture.run([
      { startText: "<", endText: ">", replacement: "[old]" },
      { afterText: "b", insert: "!" },
      { startText: "[", endText: "]", replacement: "first" },
    ]);

    expect(await fixture.contents()).toBe("afirstb![old]c");
  });

  it("cannot target an anchor introduced by an earlier edit", async () => {
    const fixture = await setup();

    await expect(fixture.run([
      { startText: "[", endText: "]", replacement: "introduced" },
      { afterText: "introduced", insert: "!" },
    ])).rejects.toThrow("No occurrence of edits[1].afterText found");

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it.each([
    { edits: [], error: "at least one edit" },
    { edits: [{ startText: "", endText: "]", replacement: "new" }], error: "edits[0].startText must not be empty" },
    { edits: [{ afterText: "", insert: "new" }], error: "edits[0].afterText must not be empty" },
    { edits: [{ startText: "missing", endText: "]", replacement: "new" }], error: "No occurrence of edits[0].startText found" },
    { edits: [{ startText: "[", endText: "missing", replacement: "new" }], error: "No occurrence of edits[0].endText found" },
    { edits: [{ afterText: "missing", insert: "new" }], error: "No occurrence of edits[0].afterText found" },
  ])("rejects invalid input without changing the file: $error", async ({ edits, error }) => {
    const fixture = await setup();

    await expect(fixture.run(edits)).rejects.toThrow(error);

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it("does not create a missing file", async () => {
    const fixture = await setup();

    await expect(fixture.run([{ afterText: "before", insert: "!" }], "absent")).rejects.toThrow("ENOENT");

    await expect(readFile(join(fixture.cwd, "absent"))).rejects.toThrow("ENOENT");
  });

  it.each([
    [{ startText: "[", endText: "]", replacement: "first" }, { startText: "body", endText: "after", replacement: "second" }],
    [{ startText: "[", endText: "]", replacement: "first" }, { startText: "body", endText: "]", replacement: "second" }],
    [{ startText: "[", endText: "]", replacement: "first" }, { afterText: "body", insert: "inside" }],
  ] satisfies PatchInput["edits"][])("rejects overlapping replacements and interior insertions", async (...edits) => {
    const fixture = await setup();

    await expect(fixture.run(edits)).rejects.toThrow("overlap");

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it("rejects insertions at the same position even when anchors differ", async () => {
    const fixture = await setup();

    await expect(fixture.run([
      { afterText: "before", insert: "first" },
      { afterText: "fore", insert: "second" },
    ])).rejects.toThrow("same position");

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it("allows adjacent replacements and boundary insertions in original-position order", async () => {
    const fixture = await setup("prefix[a][b]suffix");

    await fixture.run([
      { startText: "[b", endText: "]", replacement: "B" },
      { afterText: "[a]", insert: "between" },
      { afterText: "[b]", insert: "after" },
      { startText: "[a", endText: "]", replacement: "A" },
      { afterText: "prefix", insert: "before" },
    ]);

    expect(await fixture.contents()).toBe("prefixbeforeAbetweenBaftersuffix");
  });

  it("preserves outside bytes and inserted text when anchors need normalized matching", async () => {
    const fixture = await setup("﻿😀intro \r\n[‘start’  \r\nbody\rend]尾\t \nlast\r\n");

    await fixture.run([{ startText: "['start'\n", endText: "end]", replacement: "Ｎew\r\n\t" }]);

    expect(await readFile(fixture.file)).toEqual(Buffer.from("﻿😀intro \r\nＮew\r\n\t尾\t \nlast\r\n"));
  });

  it("rejects invalid UTF-8 without rewriting bytes", async () => {
    const fixture = await setup();
    const bytes = Buffer.from([0x5b, 0xff, 0x5d]);
    await writeFile(fixture.file, bytes);

    await expect(fixture.run([{ startText: "[", endText: "]", replacement: "new" }])).rejects.toThrow("UTF-8");

    expect(await readFile(fixture.file)).toEqual(bytes);
  });

  it("restores original bytes after a partial write failure", async () => {
    const fixture = await setup();
    const actual = await vi.importActual<typeof filesystem>("node:fs/promises");
    vi.mocked(filesystem.writeFile).mockImplementationOnce(async (path) => {
      await actual.writeFile(path, "partial");
      throw new Error("disk failure");
    });

    await expect(fixture.run([{ startText: "[", endText: "]", replacement: "new" }])).rejects.toThrow("disk failure");

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it("reports failed restoration instead of claiming the file was restored", async () => {
    const fixture = await setup();
    const actual = await vi.importActual<typeof filesystem>("node:fs/promises");
    const writeError = new Error("disk failure");
    const restoreError = new Error("restore failure");
    vi.mocked(filesystem.writeFile).mockImplementationOnce(async (path) => {
      await actual.writeFile(path, "partial");
      throw writeError;
    }).mockRejectedValueOnce(restoreError);

    await expect(fixture.run([{ startText: "[", endText: "]", replacement: "new" }])).rejects.toMatchObject({
      message: expect.stringContaining("could not restore"),
      errors: [writeError, restoreError],
    });

    expect(await fixture.contents()).toBe("partial");
  });

  it("leaves files unchanged when cancelled before execution", async () => {
    const fixture = await setup();
    const controller = new AbortController();
    controller.abort();

    await expect(fixture.run([{ afterText: "before", insert: "!" }], "file", controller.signal)).rejects.toThrow();

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it("queues the entire mutation behind Pi mutations, including through symlink aliases", async () => {
    const fixture = await setup();
    await symlink(fixture.file, join(fixture.cwd, "alias"));

    await withFileMutationQueue(fixture.file, async () => {
      const pending = fixture.run([{ afterText: "queued", insert: "!" }], "alias");
      await writeFile(fixture.file, "queued");
      return { pending };
    }).then(({ pending }) => pending);

    expect(await fixture.contents()).toBe("queued!");
  });

  it("serializes concurrent patches without losing either insertion", async () => {
    const fixture = await setup();

    await Promise.all([
      fixture.run([{ afterText: "before", insert: "!" }]),
      fixture.run([{ afterText: "before", insert: "!" }]),
    ]);

    expect(await fixture.contents()).toBe("before!![body]after");
  });
});
