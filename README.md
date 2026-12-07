# pi-tmux-subagent

Forked from [badlogic/pi-subagent](https://github.com/badlogic/pi-subagent).
Observable, persistent Pi subagents for independent reviews, investigations,
and delegated implementation. Each one runs in its own tmux session with a
dedicated Pi session, so you can watch it work, steer it, wait for its
result, or attach to its terminal.

This version will spawn the subagents in a tmux pane.
Also adds some tests.

## Requirements

- Pi
- tmux

Windows is not supported, because tmux has no native Windows build. Run Pi inside WSL2 instead. When tmux is missing, the extension registers no tool or command and reports the reason on session start.

Runs live under `~/.pi/agent/subagents` and are only listed by the session that spawned them. A run whose parent session file was deleted is removed on the next session start.

## Install

git clone the repo to .
pi install ./pi-tmux-subagent

Run `/reload` in an existing Pi session. The extension registers the `subagent` tool and its skill; there is no symlink to create and no `PATH` entry to add. The checkout also contains `subagent.ts`, which offers the same commands as a CLI for scripts.

## Usage

Ask for a subagent in plain language:

> Start a subagent named review that checks the current diff independently, then stop it once it has reported back.

- It inherits your provider, model, thinking level, and working directory. Ask for files, another model, or another directory when you need them.
- Restrict its tools by naming them, for example "give it only `read`, `grep`, `find`, and `ls`". That set is read-only; `bash` can also write files, so leave it out for reviews.
- Ask Pi to wait for the result, forward instructions while it works, rename the run, or stop it.
- `/subagent` lists this session's runs and attaches to one.

## Pane mode: subagents beside the parent

When the Pi session that spawns a subagent is running inside tmux (i.e. `$TMUX` is set), the subagent runs in the parent's tmux window instead of in a dedicated tmux session: the first subagent is stacked below the parent pane, and each later subagent is split side-by-side beside that first pane (a mixed layout). This makes the whole run visible next to the parent with no extra `tmux attach` step.

- The first pane is created with `tmux split-window -v -d` and keeps focus on the parent pane. Later panes are created with `tmux split-window -h -d -t <first subagent pane>`, so the subagent row sits below the parent and grows sideways with each new subagent.
- `/subagent` selects the pane and focuses it (no TUI suspension); outside tmux, attach behaves as before.
- `stop` kills the pane; suspend/resume and orphan pruning work the same as in session mode.
- The parent session is the tmux session, so panes inherit its size and any tmux layout the user has chosen.

Force either mode with `PI_SUBAGENT_MODE=session` or `PI_SUBAGENT_MODE=pane` (e.g. to test pane mode inside tmux without changing your setup, or to keep session mode inside tmux). The default is `pane` inside tmux and `session` everywhere else.

## Keep the tool out of the system prompt

The `subagent` tool is declared directly by default. Set `"exposure": "deferred"` to register it without declaring it: the tool stays available, but it no longer takes space in every request, and the model reaches it from codemode scripts as `tools.subagent({ action: ... })`.

Put the setting in one of these, highest precedence first:

| Where | Path |
| --- | --- |
| Environment | `PI_SUBAGENT_EXPOSURE=deferred` |
| Project | `.pi/subagent.json` in the repository |
| Global | `~/.pi/agent/subagent.json` |

```json
{ "exposure": "deferred" }
```

`/subagent config` prints the value in effect and where it came from. A missing file means the default; an unreadable one is reported once and ignored. The extension reads this file itself and never writes to Pi's `settings.json`.

## Quit and resume

By default, a subagent is **suspended** when the parent Pi session quits (its tmux process is killed but its transcript and metadata are kept) and **relaunched** when that session is resumed. Dead children are cleaned up at session start: any run whose parent is this session and whose pane/session is no longer alive is normalized to `exited` and no longer listed or relaunched — except suspended runs, which are relaunched instead.

To instead hard-kill every child on quit and delete its run dir/transcript, set:

```sh
PI_SUBAGENT_KILL_ON_QUIT=1
```

## Storage and upgrades

Each run lives in `$PI_CODING_AGENT_DIR/subagents/<handle>/` (`metadata.json`, `session.jsonl`, `inbox/`). `metadata.json` is schema v2. At session start, a run whose metadata cannot be read as v2 is discarded, including its transcript, after attempting to kill any process still attached to it; metadata with a newer schema version is kept but not listed. A run is kept when it belongs to this session, when its parent session file still exists, or when the parent was ephemeral (started with `--no-session`). Suspension only makes a run resumable on the next start — it does not protect it from pruning once its parent session file is gone. Downgrading the extension, or pinning a Pi release that ships an older copy, or hand-editing metadata can therefore discard a transcript. This is the current behaviour and may change to quarantine rather than delete in a future release.

## Pane-mode notes

- Panes are child processes of the tmux session, not of the parent tmux client: if the parent client detaches or the server restarts, the panes survive as long as the tmux session does.
- In pane mode, `list`, `status` and the widget report state from the pane's existence (`tmux list-panes -a -F #{pane_id}`) instead of `list-sessions`.
- Pane ids (`%12`) are tracked in `metadata.json` (`paneId`, added in v0.3.0). Older metadata without a `paneId` is treated as a session-mode run.

A deferred tool needs `codemode` or `tool_search` in the session to be reachable. When neither is available, the extension activates the tool at session start, so the tool never becomes uncallable. To declare it for a single session without editing the file, start Pi with `pi --tools +subagent`. `/subagent` and the run widget work the same either way, and the skill explains both call styles.
