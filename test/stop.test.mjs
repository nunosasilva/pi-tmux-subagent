// The "still running after the kill" branches, driven by a fake `tmux` on PATH.
// Every real kill (kill-session/kill-pane, even under remain-on-exit) removes the
// target, so the timeout branch is otherwise unreachable: the stub keeps answering
// `list-sessions` with the run's session and fails `kill-session`, deterministically.
// POSIX-only (needs an executable stub); the stub stays in its own file so the PATH
// override cannot leak into tmux.test.mjs.
import { test } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shared, commands, withAgentDir, withEnv, validMetadata, writeMetadata } from "./harness.mjs";

const win32 = process.platform === "win32";
const handle = "abc123";
const sessionName = `pi-subagent-${handle}`;

const STUB = `#!/bin/sh
# Keeps the run's session "alive" forever and fails the kill, simulating a wedged child.
case "$1" in
  list-sessions)
    echo "${sessionName}"
    exit 0
    ;;
  list-panes)
    exit 0
    ;;
  kill-session|kill-pane|kill-server)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`;

function withFakeTmux(fn) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-tmux-"));
		writeFileSync(join(dir, "tmux"), STUB, { mode: 0o755 });
		try {
			await withEnv({ PATH: `${dir}:${process.env.PATH}`, PI_SUBAGENT_MODE: "session", TMUX: undefined }, fn);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

test("stop: still-running child — error recorded, run dir kept, not suspended", { skip: win32 }, withFakeTmux(async () => {
	await withAgentDir(async (root) => {
		const runDir = join(root, "subagents", handle);
		writeMetadata(runDir, validMetadata(runDir, { state: "busy" }));
		const result = await commands.runSubagentCommand(["stop", handle], { cwd: runDir });
		assert.match(result.output, /still running; run dir kept/);
		assert.equal(existsSync(runDir), true, "run dir must be kept");
		const after = shared.readMetadata(runDir);
		assert.equal(after.state, "error");
		assert.match(after.error, /still running after the kill/);
		assert.equal(after.suspended, undefined, "must not be marked suspended");
	});
}));

test("kill-on-quit: child that won't die keeps the run dir and is marked error", { skip: win32 }, withFakeTmux(async () => {
	await withAgentDir(async (root) => {
		const runDir = join(root, "subagents", handle);
		writeMetadata(runDir, validMetadata(runDir, { state: "busy" }));
		const run = shared.readMetadata(runDir);
		await shared.suspendOrKillRuns([run], { killOnQuit: true });
		const after = shared.readMetadata(runDir);
		assert.equal(after.state, "error");
		assert.match(after.error, /did not shut down in time/);
		assert.equal(existsSync(runDir), true, "run dir must be kept");
		assert.equal(after.suspended, undefined, "kill-on-quit must not suspend");
	});
}));
