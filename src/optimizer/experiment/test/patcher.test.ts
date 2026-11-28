import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileMutationQueue, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolInput } from "../../../../test/helpers/extension.js";
import patch from "../patcher/index.js";

type PatchInput = ToolInput<typeof patch>;

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

const roots: string[] = [];
beforeEach(async () => {
  const actual = await vi.importActual<typeof filesystem>("node:fs/promises");
  vi.mocked(filesystem.writeFile).mockReset().mockImplementation(actual.writeFile);
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(original = "before[body]after") {
  const root = await mkdtemp(join(tmpdir(), "surgent-patcher-"));
  roots.push(root);
  const file = join(root, "file");
  await writeFile(file, original);
  return {
    root,
    file,
    run: (edits: PatchInput["edits"], path = "file", signal?: AbortSignal) =>
      patch.execute("patch-test", { file: path, edits }, signal, undefined, { cwd: root } as ExtensionToolContext),
    contents: () => readFile(file, "utf8"),
  };
}

describe("experimental patch tool", () => {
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

  it.each([
    { edits: [{ afterText: " ", insert: "!" }], expected: "prefix !body\tend" },
    { edits: [{ startText: " ", endText: "\t", replacement: "new" }], expected: "prefixnewend" },
  ])("accepts unique whitespace-only anchors without discarding their exact matches", async ({ edits, expected }) => {
    const fixture = await setup("prefix body\tend");

    await fixture.run(edits);

    expect(await fixture.contents()).toBe(expected);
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

  it("selects the first end after the full start, even when that end needs fuzzy matching", async () => {
    const fixture = await setup("END[one—two-END");

    await fixture.run([{ startText: "[", endText: "-", replacement: "new" }]);

    expect(await fixture.contents()).toBe("ENDnewtwo-END");
  });

  it("does not reuse the start occurrence as the end", async () => {
    const fixture = await setup("a|z");

    await expect(fixture.run([{ startText: "|", endText: "|", replacement: "new" }])).rejects.toThrow("No occurrence of edits[0].endText found after edits[0].startText");
    expect(await fixture.contents()).toBe("a|z");

  });

  it("does not select an end overlapping the full start anchor", async () => {
    const fixture = await setup("abc-tail-bc!");

    await fixture.run([{ startText: "abc", endText: "bc", replacement: "new" }]);

    expect(await fixture.contents()).toBe("new!");
  });

  it.each([
    { edits: [], error: "at least one edit" },
    { edits: [{ startText: "", endText: "]", replacement: "new" }], error: "startText must not be empty" },
    { edits: [{ startText: "[", endText: "", replacement: "new" }], error: "endText must not be empty" },
    { edits: [{ afterText: "", insert: "new" }], error: "afterText must not be empty" },
    { edits: [{ startText: "missing", endText: "]", replacement: "new" }], error: "No occurrence of edits[0].startText found" },
    { edits: [{ startText: "[", endText: "missing", replacement: "new" }], error: "No occurrence of edits[0].endText found" },
    { edits: [{ afterText: "missing", insert: "new" }], error: "No occurrence of edits[0].afterText found" },
  ])("rejects invalid input without changing the file: $error", async ({ edits, error }) => {
    const fixture = await setup();

    await expect(fixture.run(edits)).rejects.toThrow(error);

    expect(await fixture.contents()).toBe("before[body]after");
  });

  it.each([
    { original: "[one][two]", edits: [{ startText: "[", endText: "]", replacement: "new" }], error: "Neither edits[0].startText nor edits[0].endText is unique" },
    { original: "target— target-", edits: [{ afterText: "target-", insert: "!" }], error: "More than one occurrence of edits[0].afterText found" },
    { original: "aaa", edits: [{ afterText: "aa", insert: "!" }], error: "More than one occurrence of edits[0].afterText found" },
  ])("rejects ambiguous anchors, including fuzzy and overlapping occurrences", async ({ original, edits, error }) => {
    const fixture = await setup(original);

    await expect(fixture.run(edits)).rejects.toThrow(error);

    expect(await fixture.contents()).toBe(original);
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
    const fixture = await setup("\ufeff😀intro \r\n[‘start’  \r\nbody\rend]尾\t \nlast\r\n");

    await fixture.run([{ startText: "['start'\n", endText: "end]", replacement: "Ｎew\r\n\t" }]);

    expect(await readFile(fixture.file)).toEqual(Buffer.from("\ufeff😀intro \r\nＮew\r\n\t尾\t \nlast\r\n"));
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
    await symlink(fixture.file, join(fixture.root, "alias"));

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
