# pi-optimizer

A [Pi](https://github.com/earendil-works/pi) extension that keeps your coding agent's context focused on the task.

In a long session, the model's context fills up with tool output that has stopped being useful: files read more than once, search results padded with surrounding lines, and failed commands. That clutter costs tokens and can pull the model's attention away from the code that matters. pi-optimizer cleans it up automatically and helps the agent read only the code it needs.

It is also built into [surgent](https://github.com/thien2218/surgent).

## Install

```bash
pi install npm:pi-optimizer
pi list
```

Then start or restart Pi in your project. Everything below works automatically; there is nothing to configure.

The first time you start Pi in a Git repository with supported code, pi-optimizer finds the repository's main languages, saves them as `languages` in `.pi/settings.json`, and asks to download code parsers for them. Your answer is remembered for that repository. To change which languages get parsers, edit that list using these names: `typescript`, `python`, `go`, `java`, `rust`, `c`, `cpp`, `csharp`, `ruby`, `kotlin`, `zig`.

> **Using surgent?** pi-optimizer is already included. Do not install it separately, or the same tools will be registered twice.

## How it saves context

Your session history is never rewritten. pi-optimizer formats tool output more compactly as it is produced, and trims what the model sees on later requests.

### Read code by structure, not by file

Agents often read a whole file to find one function. pi-optimizer gives the agent an outline first: the functions, classes, and methods in a file or folder, with the lines where each one lives.

```text
src/web-tools/web-fetch/helpers.ts
 [func] toCanonicalUrl L10-L17; getValidatedUrl L53-L67
```

From the outline, the agent can fetch just the function it needs, or only its signature, instead of the whole file. Folder outlines skip files excluded by your `.gitignore`.

The agent uses this through the `code_map` and `inspect` tools. They support these languages:

| Language | File extensions                              | Parser package                             |
| -------- | -------------------------------------------- | ------------------------------------------ |
| JS/TS    | `.ts` `.tsx` `.js` `.jsx` `.mjs` `.cjs`      | `tree-sitter-typescript`                   |
| Python   | `.py`                                        | `tree-sitter-python`                       |
| Go       | `.go`                                        | `tree-sitter-go`                           |
| Java     | `.java`                                      | `tree-sitter-java`                         |
| Rust     | `.rs`                                        | `tree-sitter-rust`                         |
| C        | `.c`                                         | `tree-sitter-c`                            |
| C++      | `.cpp` `.cc` `.cxx` `.h` `.hpp` `.hh` `.hxx` | `tree-sitter-cpp`                          |
| C#       | `.cs`                                        | `tree-sitter-c-sharp`                      |
| Ruby     | `.rb` `.rake` `.gemspec`                     | `tree-sitter-ruby`                         |
| Kotlin   | `.kt` `.kts`                                 | `@tree-sitter-grammars/tree-sitter-kotlin` |
| Zig      | `.zig`                                       | `@tree-sitter-grammars/tree-sitter-zig`    |

C headers (`.h`) are read with the C++ parser, which also understands C.

### Experimental anchor patches

Editing a file normally means the model repeats the text it wants to replace. The experimental `patch` tool lets it name only where that text starts and ends, so replacing a long block costs a few words instead of the whole block:

```text
{ file: string, edits: Array<{ startText: string, endText: string, replacement: string } | { afterText: string, insert: string }> }
```

- A `startText`/`endText` edit replaces everything from `startText` through `endText`, both included, with `replacement`. Empty `replacement` deletes the range.
- An `afterText` edit inserts `insert` immediately after its anchor, with no added formatting.
- Anchors are literal text. `afterText` must match exactly one place. In a range, `startText` or `endText` must be unique: a unique `startText` selects the first `endText` after it; otherwise a unique `endText` selects the nearest `startText` before it.
- Matching tolerates trailing whitespace and typographic quote, dash, and space differences.

Every edit in a call is resolved against the file as it was before the call. If an anchor is missing or ambiguous, or two edits overlap or insert at the same position, nothing is written. The file must already exist and be UTF-8 text; `patch` does not create files.

In surgent, `patch` replaces `edit` for every model. In Pi, `patch` is available alongside `edit` and `write`.

### Compact command output

Command output reaches the model as it would read in a terminal, without the clutter that only matters on screen:

- Colors and other terminal escape codes are removed.
- A line redrawn in place, such as a progress bar, keeps only its final state.
- Trailing spaces and tabs are trimmed.
- A line printed several times in a row appears once, followed by a note like `[above line repeated 12 more times]`. The note is used only when it is shorter than the repeats it replaces.

### Grouped search results

Search results are grouped under each file instead of repeating the file path on every matching line. These results:

```text
src/server.ts:12: const port = readPort();
src/server.ts:40: server.listen(port);
src/config.ts:8: export function readPort() {
```

reach the model as:

```text
src/server.ts
12: const port = readPort();
40: server.listen(port);
src/config.ts
8: export function readPort() {
```

### Clean up seen results when you resume

Once the model has seen a result and moved on, some of it stops being useful. When a session starts or resumes, pi-optimizer tidies up results the model has already replied to:

- Failed tool calls are removed, together with the call that produced them. Calls blocked before they ran, for example by a permission rule or a rejected prompt, are kept so the model remembers what was refused and why.
- Failed shell commands are kept, because their errors are often still relevant, until the same command runs again and its newer output replaces them.
- File searches and directory listings that found nothing are removed.
- Search results keep their matching lines but drop the surrounding context lines.

Results the model has not replied to yet are left intact. The cleanup is saved to the session, so it carries over to later resumes and forks. It runs only at session start, because editing earlier turns mid-session would make your model provider discard its cached copy of the conversation from that point on, costing more than the cleanup saves. Results produced during the session are cleaned up the next time you resume it.

### Skip outdated file contents when you resume

When a session starts or resumes, pi-optimizer looks back through the conversation, up to the last compaction, for file contents that have gone stale:

- If a file was later rewritten or read again in full, earlier reads, edits, and writes of that file are hidden from the model.
- If the agent looked up the same function more than once, only the latest lookup is kept.

This check runs when the session starts. Changes made during the session are picked up the next time you resume it.

## Requirements

- Node.js 22.19 or newer
- Pi
- npm, to download code parsers

## License

[MIT](LICENSE)
