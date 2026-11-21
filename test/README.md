# Testing surgent

This guide helps contributors choose, place, and run tests for surgent. Tests should provide confidence in behavior that users or integrations depend on while remaining fast, diagnostic, and resilient to internal refactoring.

## Testing approach

Start with the risk, not the implementation. Name the plausible regression, identify what a caller or user can observe, and choose the cheapest test that proves it. High-risk behavior—especially permission enforcement, secret redaction, lifecycle cleanup, persistence, and external boundaries—deserves stronger failure coverage than low-impact internals.

Use the **lowest sufficient test layer**:

- **Unit:** deterministic behavior with directly supplied dependencies.
- **Contract:** the public shape through which Pi interacts with an extension.
- **Integration:** real local I/O or collaboration among surgent modules.
- **End to end (E2E):** behavior that requires launching the CLI as a user would.

Do not repeat the same assertion at every layer. Higher layers should prove wiring, serialization, lifecycle, process behavior, or another guarantee unavailable below. Observe returned decisions, registrations, emitted results, files, or process status—not private methods or incidental call sequences.

## Test tree and ownership

The `test/` tree separates suites from reusable assets:

- **`helpers/`** owns shared utilities and focused factories. Do not hide behavior-relevant defaults in them.
- **`fixtures/`** owns small, static, portable inputs that are clearer as files. They must be inert and credential-free.
- **`unit/`** owns deterministic logic and small component suites. Mirror `src/` areas when useful.
- **`contracts/`** owns Pi-facing registrations, metadata, handlers, event responses, and lifecycle hooks.
- **`integration/`** owns real local-boundary and multi-module suites.
- **`e2e/`** owns process-level CLI lifecycle and offline agent journeys.

Keep suite-specific setup nearby. Promote only genuinely shared code to `helpers/`.

## Choosing a layer

### Unit tests

Use unit tests for parsing, matching, normalization, transformations, state transitions, and small UI components. surgent examples include resolving a permission decision from rules, checking path boundaries, parsing command input, or replacing detected secrets in text.

Supply dependencies directly. When control is needed, mock an external boundary such as a provider SDK, remote `fetch`, process execution, or Pi capability. Do not mock adjacent surgent modules merely to isolate the subject; that can hide broken collaboration.

### Contract tests

Use contract tests for Pi extensions. Load the extension with a typed recording fake for `ExtensionAPI`, capture the tools, commands, shortcuts, or event handlers it registers, and invoke them through the public shapes Pi uses. Examples include verifying that the MCP extension registers its command and tools, that a permission hook blocks a denied tool call, or that the redactor transforms supported tool results.

Use `helpers/extension.ts` to record registrations and retrieve required tools, commands, shortcuts, and individual event handlers. Supply additional Pi capabilities explicitly; unsupported calls and missing registrations fail. Keep extension-specific contexts and expected registration names in suite-specific setup. The helper does not dispatch events or recreate Pi's runtime.

### Integration tests

Use integration tests when correctness depends on real local I/O or cross-module behavior. Appropriate boundaries include a temporary filesystem workspace, a disposable Git repository, a child process, a loopback HTTP server, or a local MCP server or transport. For example, verify that persisted settings are read back correctly, that checkpoint behavior operates in a temporary repository, or that an MCP client connects and disposes through a local transport.

Keep remote services out. Use operating-system-assigned ports and readiness events rather than sleeps.

### E2E tests

Use E2E tests sparingly for guarantees that require the packaged entry point or full process lifecycle. CLI startup, argument handling, offline startup failure, exit status, and clean shutdown are suitable examples. Prefer contract or integration coverage for behavior below the process boundary, especially interactive TUI details that would otherwise depend on terminal timing.

## Writing durable tests

Name files `*.test.ts`. Use behavior-focused names that state the condition and result, such as `blocks a write outside the allowed root`. Test one observable guarantee at a time.

Import Vitest APIs explicitly:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
```

surgent uses NodeNext ESM. Include `.js` extensions in relative imports, including imports of TypeScript source files:

```ts
import { resolvePermission } from "../../src/permission/resolution.js";
```

Assert contract-relevant outcomes directly. Keep expected values small and explicit; avoid capturing entire sessions, object graphs, or error stacks. Never include real secrets in expected output.

## Isolation and cleanup

Every test must run offline, independently, and in any order. Isolate `HOME`, `cwd`, and a temporary workspace when code reads user or process state. Never modify the checkout.

Do not make provider calls, read credentials, or pass API keys to child processes. Use and restore fake timers for time-dependent behavior. Let the operating system choose ports. Register cleanup when acquiring resources, and release directories, servers, clients, streams, subscriptions, and child processes after failures too.

## Security regressions

Permission and redactor behavior is security-critical and must fail closed: ambiguous, malformed, missing, or unavailable state must not grant access or expose content. Permission tests should distinguish allowed, blocked, and ask outcomes, including precedence and path boundaries. Redactor tests should prove that outputs conceal fake secrets and secret-bearing writes or edits are blocked.

Place regressions at the lowest layer that reproduces the defect. Add boundary coverage only when wiring, persistence, or transport contributed. Assert security decisions directly rather than with snapshots.

## Run tests

Run the full suite, including E2E tests:

```bash
pnpm test
```

Run a focused file or directory while iterating:

```bash
pnpm exec vitest run <path>
```

### Linux E2E prerequisites

CLI E2E tests require:

- Linux with user and network namespaces permitted for the current user;
- `unshare` from `util-linux`;
- Node.js 22.19 or newer;
- `git`, `npm`, and `tar` on `PATH`; and
- the repository dependencies already installed.

Verify namespace isolation before running the suite:

```bash
unshare --user --map-root-user --net -- node --version
```

The command must print the Node.js version and exit successfully. Restricted containers and CI workers may deny namespace creation; use a compatible Linux runner in that case. Do not disable E2E isolation or apply broad privileged settings to make the check pass.

Run only the E2E suite with:

```bash
pnpm exec vitest run test/e2e
```

Every E2E subprocess runs under `unshare --user --map-root-user --net --`. The helper gives it a temporary `HOME` and working directory, passes a credential-free environment allowlist with `PI_OFFLINE=1`, and blocks external network access. No runtime account or provider credential is required. Package tests use the checkout's existing dependencies; they do not perform a fresh registry install. If isolation is unavailable, E2E setup fails rather than skipping tests or falling back to an online process.

Type-check separately from the test run:

```bash
pnpm tsc --noEmit
```

### Change-focused UI smoke check

For contributors reviewing a TUI change, check only the affected components, not every feature on every release. This visual pass complements automated tests; it is not a backend regression suite.

> **Warning:** Run only in a disposable Git repository, never in the surgent checkout or a valuable working tree. UI actions can change or remove files.

Use Node.js 22.19 or newer, Git, installed checkout dependencies, and a terminal that supports the relevant modifier keys. Start an allowlisted child shell to exclude inherited provider credentials and Pi auth/session overrides. Replace `/path/to/surgent` with the checkout path:

```bash
env -i PATH="$PATH" TERM="${TERM:-xterm-256color}" bash --noprofile --norc
export SURGENT_ROOT=/path/to/surgent
export SURGENT_SMOKE_ROOT="$(mktemp -d)"
export HOME="$SURGENT_SMOKE_ROOT/home"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_DATA_HOME="$HOME/.local/share"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
export GIT_CEILING_DIRECTORIES="$SURGENT_SMOKE_ROOT"
mkdir -p "$HOME" "$SURGENT_SMOKE_ROOT/repo"
cd "$SURGENT_SMOKE_ROOT/repo"
git init
node "$SURGENT_ROOT/bin/surgent.js"
```

Do not reuse real session storage or paste real secrets; use unmistakably fake values. Check the affected dialogs and interactions:

- Navigate with the documented keys; focus should reach the active control and return after closing nested dialogs.
- Scroll long lists or content; inspect narrow layouts and confirm ANSI styling stays readable without raw escape sequences.
- Cancel a dialog and confirm no partial configuration or file changes were saved.
- For a change to the custom permission prompt, try **allow**, **deny**, and **cancel** on a harmless action; denied or cancelled actions should leave the target unchanged.
- Exit after the affected flow; confirm the CLI shuts down and leaves no child process running. Stop any local fixtures you started.

After exiting surgent, run `cd /`, remove only `$SURGENT_SMOKE_ROOT`, then `exit` the child shell. If provider behavior itself changed, live-provider quality or compatibility checks may be done separately with an explicitly configured account; they are optional and never required by the automated suite.

The offline scripted-provider CLI E2E suite covers write/read with generated history resumed after restart, a policy-denied write leaving its target unchanged, a `patch` and a patch blocked by a denied path, an RPC permission request failing closed when UI is unavailable, read-result redaction before RPC output and the next model request, and parent-generation abort followed by recovery. It does not establish all redaction paths, child cancellation, terminal approval UI, or full code-navigation CLI journeys. Unit, contract, and integration tests own backend guarantees at the lowest sufficient layer; useful remaining deterministic CLI journeys belong in automated tests rather than a mandatory manual checklist.

## Contributor checklist

Before submitting a test change:

1. State the realistic regression and observable guarantee.
2. Choose the lowest layer that proves it without duplicate coverage.
3. Put the suite and supporting assets in their owning directories.
4. Control external boundaries without mocking neighboring surgent modules.
5. Cover relevant failures, cleanup, and fail-closed behavior.
6. Remove dependence on network access, credentials, machine state, fixed ports, and wall-clock timing.
7. Run the focused suite, the full suite, and the separate type-check.
