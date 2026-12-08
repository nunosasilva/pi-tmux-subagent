# Tests

The test suite lives in `test/` and is run with:

```sh
npm test
```

which executes `node --test test/*.test.mjs`. There is no build step and no test framework beyond Node's built-in runner. Tests load the TypeScript sources (`shared.ts`, `commands.ts`, `config.ts`) through **jiti**, the same loader pi itself uses, so the tests exercise the real code rather than a compiled copy.

## How the harness works

`test/harness.mjs` is the shared foundation. It:

- **Loads the sources via jiti.** Node on this machine (v22) cannot strip TypeScript, so the tests resolve jiti from the newest installed pi release (`~/.pi/agent/install/releases/*/node_modules/jiti`). If no release is found, set `PI_JITI_PATH` to a jiti directory. A missing releases directory throws an actionable error, not a raw `ENOENT`.
- **Isolates the agent dir.** `withAgentDir(fn)` points `PI_CODING_AGENT_DIR` at a fresh temp directory for the duration of `fn`, so tests never touch real run data. `withEnv(vars, fn)` does the same for arbitrary environment variables (e.g. `PI_SUBAGENT_MODE`).
- **Isolates tmux.** `withTmuxTmpDir(fn)` sets `TMUX_TMPDIR` to a fresh temp directory so `tmux` commands talk to a throwaway server. The cleanup kills that server with `TMUX_TMPDIR` still active (explicit `env`), then restores the environment — the developer's real tmux server is never touched. `tmuxAvailable()` reports whether tmux is installed; tmux tests skip visibly when it is not.
- **Resolves one pi artifact.** `resolvePi()` probes `pi --version` on `PATH` (preferred) or falls back to the newest release directory, returning `{ bin, version, typesPath, typesVersion }`. `findPiTypes(version)` prefers the exact release matching the binary and falls back to the newest. Every contract assertion describes a single artifact, so a flag snapshot and an API snapshot can never silently describe different pi versions.
- **Builds fixtures.** `validMetadata(runDir, overrides)` produces a schema-v2 metadata object; `writeMetadata` persists it; `sessionFileWith(headerVersion, entries)` writes a synthetic session transcript (real header shape: no `parentId`, has `timestamp`/`cwd`); `sessionEntry`, `assistantMessage`, `userMessage`, `toolResultMessage` build the entries.

## Test files

### `wait.test.mjs` — the transcript tail-entry rule

`wait` must not return a previous turn's answer and must not fail a completed turn. These tests write synthetic transcripts and assert the result:

- complete turn → accepted
- max-tokens turn → accepted (the stop reason is not in the non-terminal set)
- refusal turn → `ok:false` with the text
- died mid-turn (trailing `toolResult`) → rejected
- non-message tail entries (`thinking_level_change`, `model_change`, `label`, `custom`, `usage`, `session`, future types) → ignored; the last message entry is used
- a user message after the assistant → rejected
- aborted turn → `ok:false` with the text
- missing session file on the exited path → rejected
- bad handle → `Invalid subagent handle`; unknown handle → `Unknown subagent`

### `lock.test.mjs` — the metadata mutex

The lock is a `.lock` directory with an ownership token (pid + nonce + timestamp). These tests pin the release and ownership rules:

- lock is released when the owner write fails (umask trick, POSIX-only, skipped as root)
- a successor's lock is not removed by a stale `finally`
- a no-owner lock is broken when the directory is stale
- a live holder blocks a second writer (deterministic)
- a lock with no owner file is not stolen while fresh (deterministic)

### `metadata.test.mjs` — validation and pruning

- `readMetadata` rejects each missing/invalid field (11 cases) and accepts valid metadata / rejects non-objects
- `updateMetadata` rejects an invalid state and leaves metadata untouched
- `updateMetadata` rejects an undefined required key (`state`, `sessionFile`, `thinking`) and leaves metadata untouched
- `updateMetadata` rejects unknown keys
- `pruneOrphanRuns`: corrupt metadata is deleted; v3 metadata is kept (`hasNewerSchema`); current session's run is kept; other session with existing `parentSessionFile` is kept; ephemeral parent (no `parentSessionFile`) is kept; other session with missing `parentSessionFile` is deleted
- `effectiveRunState`: dead `error` stays `error`; dead `busy`/`idle`/`starting` normalize to `exited`

### `pi-contract.test.mjs` — pi version drift

These tests assert the extension's assumptions about the installed pi still hold. They skip visibly when pi or its types are unavailable.

- `pi --help` lists every flag we emit (`--session`, `--provider`, `--model`, `--thinking`, `--tools`, `--extension`, `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-context-files`)
- `pi --help` thinking levels match `VALID_THINKING_LEVELS` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
- extension API names exist in `types.d.ts` (`agent_settled`, `agent_start`, `session_start`, `session_shutdown`, `resources_discover`, `setActiveTools`, `getActiveTools`, `getAllTools`, `setSessionName`, `setWidget`, `belowEditor`, `deliverAs`, `deferred`, `promptGuidelines`, `promptSnippet`, `isIdle`, `hasUI`, `exposure`)

### `tmux.test.mjs` — tmux behaviour

Isolated with `TMUX_TMPDIR`; skipped when tmux is unavailable.

- `paneExists`: a real pane is found, a dead pane is not
- `paneExists`: a pane retained by `remain-on-exit` is not alive
- session lifecycle: `new-session`, `list-sessions`, `has-session`, `kill-session`
- `waitForRunGone`: false while the session is alive, true once it is killed
- `stop`: removes the run dir when the killed child never records its exit
- `stop` in pane mode: removes the run dir when the killed pane never records its exit
- `wait`: a busy run with a live session times out
- `firstAlivePane`: skips dead panes, returns the alive run, all dead yields `undefined`

### `suspend.test.mjs` — the shutdown lifecycle

`shared.suspendOrKillRuns` is the extracted session-shutdown logic (`index.ts` delegates to it). Dead runs are removed unless suspended; live runs are marked suspended (default) or killed for good (`killOnQuit`).

- dead run, not suspended: run dir is removed
- dead run, suspended: run dir is kept, marker untouched
- live run, suspend: marked suspended in metadata, session gone, run dir kept
- live run, kill-on-quit: run dir removed once the child is gone

### `stop.test.mjs` — the still-running branch

A fake `tmux` on `PATH` (POSIX-only, in its own file so the `PATH` override cannot leak) keeps the run's session "alive" and fails the kill — deterministically reproducing a wedged child.

- `stop`: error recorded, run dir kept, not marked suspended
- kill-on-quit: error recorded, run dir kept, not marked suspended

### `misc.test.mjs` — helpers and config

- `assistantText` joins text blocks and ignores others; falls back to `errorMessage` and to a placeholder
- `readLastMessageEntry` ignores bookkeeping entries and selects the active branch
- `sessionFormatVersion` reads the header version (and requires `type === "session"`)
- `isValidPaneId` and `isValidRunName`
- `readSubagentConfig`: env > project > global > default; invalid JSON and invalid exposure fall through

### `commands.test.mjs` — command-level paths

- `send`: the `--` escape passes a leading-dash message through literally (parse succeeds; the run is not alive so the command fails later with "is not running"); an unknown flag still fails with `Unknown send argument`
- `rename`: a 65-character name is rejected; a valid name is persisted
- `status`: a dead pane in pane mode reports `exited` with no attach line (isolated tmux, so a real server with ≥1000 panes can't make the dead pane look alive)

### `shared.test.mjs` — concurrency and misc

- `updateMetadata` preserves fields and breaks a stale lock
- `updateMetadata` returns `undefined` for a missing run dir
- `pendingInbox` ignores stale messages
- concurrent writers preserve both fields (probabilistic smoke test)
- `waitForRunShutdown` returns `true` for an exited run

## Conventions

- **Isolation.** Every test that touches the filesystem or tmux uses a temp directory and restores the environment afterwards. Tests never touch the developer's real run data or tmux server.
- **Deterministic.** Tests that can be deterministic are; the one probabilistic test (concurrent writers) is labeled as such and is a smoke test, not a proof.
- **Skip visibly.** tmux tests skip when tmux is absent; pi-contract tests skip when pi or its types are unavailable. A skip is visible in the output, never a silent pass.
- **Fixture fidelity.** Synthetic transcripts use the real pi header shape (`type: "session"`, `version`, `id`, `timestamp`, `cwd` — no `parentId`) so the parsers are exercised against realistic input.
- **No network, no real pi runs.** Tests never spawn a real pi process; they exercise the extension's own logic against synthetic data.

## What is deliberately not covered

- The end-to-end path (spawn a subagent, quit the parent mid-turn, resume, confirm the child comes back with its transcript). This is a manual smoke test.
- `buildArgv` extraction — the one structural follow-up deferred as a deliberate change (it needs a module split).
