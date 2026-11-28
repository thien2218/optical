# AGENTS.md

## What is `surgent`

`surgent` is a CLI coding agent that extends the `@earendil-works/pi-coding-agent` framework with custom tools, commands, and UI. It runs as a TUI via the `surgent` command. If you have `inpsect` and `code_map` tools, you are operating using this harness with its provided capabilities.

## Project structure

```text
.
├── bin
│   ├── surgent.js
│   └── build.mjs
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── bench
├── src
│   ├── agent
│   ├── checkpoint
│   ├── cleanup
│   ├── code-diff
│   ├── commands
│   ├── optimizer
│   ├── permission
│   ├── questionnaire
│   ├── redactor
│   ├── subagent
│   ├── ui
│   ├── utils.ts
│   └── web-tools
├── test
└── tsconfig.json
```

## Reference documentation

Before implementing or modifying any feature, read the relevant pi docs:

- **Extensions** (tools, commands, events, lifecycle): `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`
- **TUI/Custom UI**: `node_modules/@earendil-works/pi-coding-agent/docs/tui.md`
- **SDK usage**: `node_modules/@earendil-works/pi-coding-agent/docs/sdk.md`
- **Models/providers**: `node_modules/@earendil-works/pi-coding-agent/docs/models.md`
- **Skills and prompts**: `node_modules/@earendil-works/pi-coding-agent/docs/skills.md`
- **Examples**: `node_modules/@earendil-works/pi-coding-agent/examples/extensions/`

## How to implement features

All features are **pi extensions** — TypeScript modules that export a default function receiving the `ExtensionAPI` instance. Extensions are registered in `.pi/settings.json`.

The three kinds of extensions used in this project:

- **Tools** — callable by the AI during a session (register with `pi.registerTool()`)
- **Commands** — slash commands for the user in the TUI (register with `pi.registerCommand()`)
- **UI components** — visual customizations rendered in the TUI (register with `pi.registerMessageRenderer()` or `ctx.ui.custom()`)

Multi-file extensions live as a directory under `src/` with an `index.ts` entry point. Single-concern additions can be a single `.ts` file.

## Guideline

- Run `pnpm test` without a max workers limit. Run E2E tests separately with `pnpm test:e2e` only when affected by the changes.
- Single char variable names are strictly forbidden.
- When fixing a tool, don't call it to validate. Tools need to be manually reloaded by user first for a fix to work.
- Names should use as few words as possible and have no more than 4 words.
- When asked to commit, commit the working tree as is. Split into separate commits only along whole files that hold independent changes; changes entangled in the same files go in one commit. Never reset, stash, rewrite files, or split hunks to build intermediate states. Use formats `<type>: <desc>` or `<type>(<scope>): <desc>` for messages.
- When tasked with researching to implement new feature or update existing one, also look into open source coding harnesses like OpenCode, Codex and Gemini CLI.
- Avoid nested ternary operators.
- Always use `npm version` to bump surgent version
- Edits to built-in agents (`src/agent/built-in/*.md`) must match the file's existing prose and output style: terse fragments in `general.md`, full sentences in the others.
