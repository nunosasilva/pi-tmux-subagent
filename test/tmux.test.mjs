// tmux-version-sensitive tests, isolated with TMUX_TMPDIR so they never touch the real server.
import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shared, commands, withAgentDir, withEnv, validMetadata, writeMetadata } from "./harness.mjs";

function tmuxAvailable() {
	const result = spawnSync("tmux", ["-V"], { encoding: "utf8" });
	return !result.error && result.status === 0;
}

function withTmuxTmpDir(fn) {
	return async () => {
		const tmp = mkdtempSync(join(tmpdir(), "pi-subagent-test-tmux-"));
		const previous = process.env.TMUX_TMPDIR;
		process.env.TMUX_TMPDIR = tmp;
		try {
			await fn();
		} finally {
			// Kill the isolated server while TMUX_TMPDIR is still active, then restore.
			spawnSync("tmux", ["kill-server"], { encoding: "utf8", env: { ...process.env, TMUX_TMPDIR: tmp } });
			if (previous === undefined) delete process.env.TMUX_TMPDIR;
			else process.env.TMUX_TMPDIR = previous;
			rmSync(tmp, { recursive: true, force: true });
		}
	};
}

test("paneExists: real pane is found, dead pane is not", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	const created = spawnSync("tmux", ["new-session", "-d", "-s", "isolated", "-P", "-F", "#{pane_id}"], { encoding: "utf8" });
	assert.equal(created.status, 0, created.stderr);
	const paneId = created.stdout.trim();
	assert.match(paneId, /^%[0-9]+$/);
	assert.equal(shared.paneExists(paneId), true);
	spawnSync("tmux", ["kill-session", "-t", "isolated"]);
	assert.equal(shared.paneExists(paneId), false);
	assert.equal(shared.paneExists("%999"), false);
	assert.equal(shared.paneExists("not-a-pane"), false);
}));

test("session lifecycle: new-session, list-sessions, has-session, kill-session", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	spawnSync("tmux", ["new-session", "-d", "-s", "isolated"]);
	const sessions = shared.listTmuxSessions();
	assert.ok(sessions.has("isolated"));
	assert.equal(shared.tmuxSessionExists("isolated"), true);
	spawnSync("tmux", ["kill-session", "-t", "isolated"]);
	assert.equal(shared.tmuxSessionExists("isolated"), false);
}));

test("wait: busy run with a live session times out", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		const sessionFile = join(runDir, "session.jsonl");
		writeMetadata(runDir, validMetadata(runDir, { state: "busy", sessionFile }));
		// A live tmux session with the expected name keeps the run "busy".
		const sessionName = `pi-subagent-${handle}`;
		spawnSync("tmux", ["new-session", "-d", "-s", sessionName]);
		try {
			await assert.rejects(
				commands.runSubagentCommand(["wait", handle, "--timeout", "1"], {
					sessionId: "parent",
					sessionFile: "/dev/null",
					cwd: runDir,
				}),
				/Timed out after 1s/,
			);
		} finally {
			spawnSync("tmux", ["kill-session", "-t", sessionName]);
		}
	});
}));
