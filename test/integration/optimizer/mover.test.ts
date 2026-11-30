import { link, readFile, symlink, writeFile } from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { join } from "node:path";
import { initTheme, type ExtensionToolContext, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import move from "../../../src/optimizer/mover/index.js";
import type { ToolInput } from "../../helpers/extension.js";
import { createWorkspace } from "../../helpers/workspace.js";

type MoveInput = ToolInput<typeof move>;

const theme = { fg: (_color: string, text: string) => text } as Theme;

function renderedText(component: Component) {
  return component.render(80).map((line) => stripTerminalSequences(line).trimEnd()).join("\n").trimEnd();
}

function renderResult(result: Awaited<ReturnType<typeof move.execute>>) {
  const context = { isError: false } as Parameters<NonNullable<typeof move.renderResult>>[3];
  return renderedText(move.renderResult!(result, { expanded: false, isPartial: false }, theme, context));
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

async function setup(source = "before[block]after", dest = "target!") {
  const workspace = await createWorkspace({ prefix: "surgent-mover-" });
  const path = (name: string) => join(workspace.cwd, name);
  await writeFile(path("source"), source);
  await writeFile(path("dest"), dest);
  const input: MoveInput = {
    source: { file: "source", startText: "[", endText: "]" },
    dest: { file: "dest", afterText: "target" },
  };
  return {
    path,
    input,
    run: (params: MoveInput = input, signal?: AbortSignal) =>
      move.execute("move-test", params, signal, undefined, { cwd: workspace.cwd } as ExtensionToolContext),
    contents: (name: string) => readFile(path(name), "utf8"),
  };
}

describe("move tool", () => {
  it.each([false, true])("transfers only startText without endText (duplicate: %s)", async (duplicate) => {
    const fixture = await setup();

    await fixture.run({
      ...fixture.input,
      source: { file: "source", startText: "[block]" },
      duplicate,
    });

    expect(await fixture.contents("dest")).toBe("target[block]!");
    expect(await fixture.contents("source")).toBe(duplicate ? "before[block]after" : "beforeafter");
  });

  it("shows only source and destination paths in the call", () => {
    const args = {
      source: { file: "src/old.ts", startText: "start", endText: "end" },
      dest: { file: "src/new.ts", afterText: "anchor" },
      duplicate: true,
    };
    const context = { isPartial: true, expanded: true } as Parameters<NonNullable<typeof move.renderCall>>[2];

    expect(renderedText(move.renderCall!(args, theme, context))).toBe("move src/old.ts → src/new.ts");
  });

  it.each([false, true])("renders only files changed by a cross-file transfer (duplicate: %s)", async (duplicate) => {
    const fixture = await setup();

    const output = renderResult(await fixture.run({ ...fixture.input, duplicate }));

    expect(output).toContain("dest\n-1 target!\n+1 target[block]!");
    if (duplicate) {
      expect(output).not.toContain("source");
    } else {
      expect(output).toContain("source\n-1 before[block]after\n+1 beforeafter");
    }
  });

  it("renders one diff for a move within the same file", async () => {
    const fixture = await setup("before[block]target!");
    const args = { ...fixture.input, dest: { file: "source", afterText: "target" } };

    const output = renderResult(await fixture.run(args));

    expect(output).toBe("source\n-1 before[block]target!\n+1 beforetarget[block]!");
  });

  it.each([true, false, undefined])("duplicate=%s transfers inclusive text without adding whitespace", async (duplicate) => {
    const fixture = await setup();

    const result = await fixture.run({ ...fixture.input, duplicate });

    expect(await fixture.contents("dest")).toBe("target[block]!");
    expect(await fixture.contents("source")).toBe(duplicate ? "before[block]after" : "beforeafter");
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Successfully") });
  });

  it.each([
    { source: "target![block]after", expected: "target[block]!after" },
    { source: "before[block]target!", expected: "beforetarget[block]!" },
  ])("cuts within one file while adjusting destination offsets", async ({ source, expected }) => {
    const fixture = await setup(source);

    await fixture.run({ ...fixture.input, dest: { file: "source", afterText: "target" } });

    expect(await fixture.contents("source")).toBe(expected);
  });

  it("copies within a block using the original destination", async () => {
    const fixture = await setup();

    await fixture.run({ ...fixture.input, duplicate: true, dest: { file: "source", afterText: "block" } });

    expect(await fixture.contents("source")).toBe("before[block[block]]after");
  });

  it("preserves CRLF, BOM, Unicode and trailing whitespace when matching normalized anchors", async () => {
    const source = "﻿intro\r\n[‘start’  \r\nbody\r\nend]tail";
    const fixture = await setup(source);

    await fixture.run({ ...fixture.input, source: { file: "source", startText: "['start'\n", endText: "end]" } });

    expect(await fixture.contents("dest")).toBe("target[‘start’  \r\nbody\r\nend]!");
    expect(await fixture.contents("source")).toBe("﻿intro\r\ntail");
  });

  it.each([
    { start: "missing", end: "]", after: "target", error: "No occurrence of source.startText found" },
    { start: "[", end: "missing", after: "target", error: "No occurrence of source.endText found" },
    { start: "[", end: "]", after: "missing", error: "No occurrence of dest.afterText found" },
    { start: "", end: "]", after: "target", error: "source.startText must not be empty" },
  ])("leaves files unchanged on invalid anchors: $error", async ({ start, end, after, error }) => {
    const fixture = await setup();

    await expect(fixture.run({ ...fixture.input, source: { file: "source", startText: start, endText: end }, dest: { file: "dest", afterText: after } })).rejects.toThrow(error);

    expect(await fixture.contents("source")).toBe("before[block]after");
    expect(await fixture.contents("dest")).toBe("target!");
  });

  it("leaves the source unchanged when the destination file does not exist", async () => {
    const fixture = await setup();

    await expect(fixture.run({ ...fixture.input, dest: { file: "absent", afterText: "target" } })).rejects.toThrow("ENOENT");

    expect(await fixture.contents("source")).toBe("before[block]after");
    await expect(fixture.contents("absent")).rejects.toThrow("ENOENT");
  });

  it("rejects a cut into its own block through a symlink alias", async () => {
    const fixture = await setup();
    await symlink(fixture.path("source"), fixture.path("alias"));

    await expect(fixture.run({ ...fixture.input, dest: { file: "alias", afterText: "block" } })).rejects.toThrow("into itself");

    expect(await fixture.contents("source")).toBe("before[block]after");
  });

  it("rejects hard-linked source and destination without losing text", async () => {
    const fixture = await setup();
    await link(fixture.path("source"), fixture.path("alias"));

    await expect(fixture.run({ ...fixture.input, dest: { file: "alias", afterText: "after" } })).rejects.toThrow("hard links");

    expect(await fixture.contents("source")).toBe("before[block]after");
  });

  it("rejects invalid UTF-8 without rewriting bytes", async () => {
    const fixture = await setup();
    const bytes = Buffer.from([0x5b, 0xff, 0x5d]);
    await writeFile(fixture.path("source"), bytes);

    await expect(fixture.run()).rejects.toThrow("UTF-8");

    expect(await readFile(fixture.path("source"))).toEqual(bytes);
    expect(await fixture.contents("dest")).toBe("target!");
  });

  it("restores both files if a source write partially fails after destination write", async () => {
    const fixture = await setup();
    const actual = await vi.importActual<typeof filesystem>("node:fs/promises");
    let writes = 0;
    vi.mocked(filesystem.writeFile).mockImplementation(async (...args) => {
      writes++;
      if (writes === 2) {
        await actual.writeFile(args[0], "partial");
        throw new Error("disk failure");
      }
      return actual.writeFile(...args);
    });

    await expect(fixture.run()).rejects.toThrow("disk failure");

    expect(await fixture.contents("source")).toBe("before[block]after");
    expect(await fixture.contents("dest")).toBe("target!");
  });

  it("names the files it could not restore instead of claiming a rollback", async () => {
    const fixture = await setup();
    const actual = await vi.importActual<typeof filesystem>("node:fs/promises");
    const writeError = new Error("disk failure");
    let writes = 0;
    vi.mocked(filesystem.writeFile).mockImplementation(async (...args) => {
      writes++;
      if (writes === 2) throw writeError;
      if (writes === 3) throw new Error("restore failure");
      return actual.writeFile(...args);
    });

    await expect(fixture.run()).rejects.toMatchObject({
      message: `move failed; could not restore: ${fixture.path("source")}`,
      cause: writeError,
    });

    expect(await fixture.contents("dest")).toBe("target!");
  });

  it("leaves files unchanged when cancelled before execution", async () => {
    const fixture = await setup();
    const controller = new AbortController();
    controller.abort();

    await expect(fixture.run(fixture.input, controller.signal)).rejects.toThrow();

    expect(await fixture.contents("source")).toBe("before[block]after");
    expect(await fixture.contents("dest")).toBe("target!");
  });

  it("serializes concurrent moves so neither destination insertion is lost", async () => {
    const fixture = await setup();

    await Promise.all([
      fixture.run({ ...fixture.input, duplicate: true }),
      fixture.run({ ...fixture.input, duplicate: true }),
    ]);

    expect(await fixture.contents("dest")).toBe("target[block][block]!");
  });
});
