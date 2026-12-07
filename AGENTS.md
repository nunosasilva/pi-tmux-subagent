# AGENTS.md

Guidance for agents (human or AI) working in this repository. Read this before making changes.

## What this is

`pi-tmux-subagent` is a Pi extension (and CLI) that spawns observable, persistent Pi subagents. Each subagent runs in its own tmux session — or, in pane mode, as a horizontal pane in the parent tmux window — with a dedicated Pi session, so you can watch it work, steer it, wait for its result, or attach to its terminal.

Forked from [badlogic/pi-subagent](https://github.com/badlogic/pi-subagent). This fork adds pane mode, tests, and a few hardening fixes.

- **Version:** 0.9.0
- **Repo:** https://github.com/nunosasilva/pi-tmux-subagent (public, branch `master`)
- **Install:** `pi install ./pi-tmux-subagent` (or `npm i -g` style). Run `/reload` in an existing Pi session.
- **CLI:** `subagent.ts` offers the same commands as a CLI for scripts (`subagent spawn|list|status|send|wait|stop|rename|config`).

## Layout

| File | Role |
|---|---|
| `index.ts` | Extension entry. Registers the `subagent` tool, `/subagent` command, widget, and session lifecycle hooks (start/shutdown/switch). Not loaded in tests (imports pi-coding-agent/pi-tui). |
| `commands.ts` | Command implementations (spawn/wait/stop/list/send/status/rename/config). `runSubagentCommand(argv, context, signal)` is the single dispatch entry. |
| `shared.ts` | Shared logic: metadata schema (v2), locking, tmux helpers, transcript parsing, run lifecycle, config-adjacent helpers. |
| `config.ts` | `exposure` config: env > project > global > default (`direct` or `deferred`). |
| `subagent.ts` | CLI entry wrapping `commands.ts`. |
| `skills/subagent/SKILL.md` | The skill loaded into parent sessions (and not into child sessions). |
| `test/` | Node's built-in test runner. See `TESTS.md`. |

## Key invariants (do not break)

- **Metadata is schema v2** (`shared.ts`). `readMetadata` validates strictly: unknown keys, invalid `state`, or undefined required keys (`state`, `hasStarted`, `sessionFile`, `cwd`, `provider`, `model`, `thinking`) are rejected. `updateMetadata` rejects the same things and leaves the file untouched. A run whose metadata cannot be read as v2 is **discarded** (transcript included) at session start; newer versions are kept but hidden. See `README.md` → "Storage and upgrades".
- **The lock is a `.lock` directory** with an ownership token (pid + nonce + timestamp). Acquisition is inside try/finally; the finally only removes the lock while still owning it; a failed owner write releases the lock dir. Do not replace it with a naive `mkdir`/`rmdir` pair.
- **`wait` accepts the exited transcript only when the active branch ends in a terminal assistant entry** (`stopReason` not in `{toolUse, pending, deferred}`). A broken run (`error`/`aborted`) returns `ok:false`. Do not revert to "any assistant entry is enough".
- **`stop` records `state:"error"`**; `effectiveRunState` only normalizes `starting`/`busy`/`idle` → `exited`. A dead `error` run stays `error`.
- **tmux tests are isolated** with `TMUX_TMPDIR`; cleanup kills the isolated server with `TMUX_TMPDIR` still active (explicit `env`) before restoring the env. Never call `kill-server` without the isolated `TMUX_TMPDIR`.
- **Fixture transcripts use the real pi header shape** (`type:"session"`, `version`, `id`, `timestamp`, `cwd` — no `parentId`).

## How to run things

```sh
npm test          # node --test test/*.test.mjs — 50 tests, no network, no real pi runs
```

Tests load the TypeScript sources via **jiti** from the newest installed pi release (`~/.pi/agent/install/releases/*/node_modules/jiti`). If no release is found, set `PI_JITI_PATH` to a jiti directory. tmux tests skip visibly when tmux is absent; pi-contract tests skip visibly when pi or its types are unavailable.

Node on this box (v22.22.1) cannot strip TypeScript, which is why jiti is used. Do not try to "fix" this by compiling; the tests are designed around it.

## Conventions

- No build step. No TypeScript compile for tests. No external test framework.
- Tests never touch the developer's real run data (`PI_CODING_AGENT_DIR` is pointed at a temp dir) or the real tmux server (`TMUX_TMPDIR` is pointed at a temp dir).
- Tests never spawn a real pi process. They exercise the extension's own logic against synthetic data.
- Commits are local by default; the user pushes. Git identity is set locally (`fork <fork@local>`) — do not use `--global`.
- The repo is public on GitHub; do not commit secrets, tokens, or anything from `~/.pi/agent`.

## Handoff

If you are picking up work in this repo, read in this order:

1. **`README.md`** — user-facing description, install, usage, storage/upgrade behaviour.
2. **`TESTS.md`** — how the test suite works and what each file covers.
3. **`shared.ts`** — the metadata schema, locking, transcript parsing, run lifecycle. This is the heart of the extension; read it before touching anything.
4. **`commands.ts`** — command implementations; note `runSubagentCommand` is the single dispatch entry.
5. **`index.ts`** — extension wiring (tool registration, widget, session hooks).
6. **`config.ts`** — exposure config.
7. **`skills/subagent/SKILL.md`** — what the parent session sees.

### Known open items (deliberate, not defects)

- **`buildArgv` extraction** — `index.ts` and `commands.ts` each build pi CLI args; the only seam where they can drift apart silently. Needs a module split; deferred as a deliberate change, not smuggled in under tests.
- **Quarantine-vs-delete** — strict validation feeding `discardRun` means field drift deletes transcripts. This is pinned as intended behaviour and documented in the README; converting to quarantine is a future product decision.
- **Manual smoke test** — the end-to-end path (spawn a subagent, quit the parent mid-turn, resume, confirm the child comes back with its transcript) is the one thing the suite deliberately does not cover. If you change lifecycle code, do this by hand.

### Review history

The extension was reviewed in an external reviewer thread (`pi-tmux-subagent-review`, see `git log` for the fixes). The reviewer approved the current state. If you make changes, send the diff to the reviewer thread for feedback before considering the work done — the reviewer is the source of truth for whether a change is acceptable.

### If you are asked to do something risky

- Do not delete or rewrite `metadata.json` files. They are the source of truth for run state.
- Do not change the metadata schema without a migration plan; the extension discards unreadable metadata.
- Do not weaken the lock or the `wait` tail-entry rule to make tests pass.
- Do not push without the user asking. The repo is public.
