// Tests for shared.suspendOrKillRuns: the session-shutdown lifecycle (dead-run cleanup,
// suspend default, kill-on-quit). Uses an isolated tmux server and agent dir.
import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shared, withAgentDir, withEnv, withTmuxTmpDir, tmuxAvailable, validMetadata, writeMetadata } from "./harness.mjs";

const HINT = "fixture run";

test("dead run, not suspended: run dir is removed", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		writeMetadata(runDir, validMetadata(runDir, { state: "busy" }));
		await shared.suspendOrKillRuns([shared.readMetadata(runDir)], { killOnQuit: false });
		assert.equal(existsSync(runDir), false, "dead+not-suspended run must be removed");
	});
}));

test("dead run, suspended: run dir is kept untouched", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		writeMetadata(runDir, validMetadata(runDir, { state: "idle", suspended: true }));
		await shared.suspendOrKillRuns([shared.readMetadata(runDir)], { killOnQuit: false });
		assert.equal(existsSync(runDir), true, "suspended run dir must be kept");
		const after = shared.readMetadata(runDir);
		assert.equal(after.suspended, true, "suspended marker must stay");
	});
}));

test("live run, suspend (default): marked suspended, killed, dir kept", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		const session = `pi-subagent-${handle}`;
		writeMetadata(runDir, validMetadata(runDir, { state: "busy" }));
		spawnSync("tmux", ["new-session", "-d", "-s", session, "--", "sleep", "30"], { encoding: "utf8" });
		try {
			await withEnv({ PI_SUBAGENT_MODE: "session", TMUX: undefined }, async () => {
				const run = shared.readMetadata(runDir);
				assert.equal(shared.runAlive(run), true, HINT);
				await shared.suspendOrKillRuns([run], { killOnQuit: false });
				assert.equal(shared.runAlive(shared.readMetadata(runDir)), false, "session must be gone");
				const after = shared.readMetadata(runDir);
				assert.equal(after.suspended, true, "run must be marked suspended");
				assert.equal(existsSync(runDir), true, "suspended run dir must be kept");
			});
		} finally {
			spawnSync("tmux", ["kill-session", "-t", session]);
		}
	});
}));

test("live run, kill-on-quit: dir removed once the child is gone", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		const session = `pi-subagent-${handle}`;
		writeMetadata(runDir, validMetadata(runDir, { state: "busy" }));
		spawnSync("tmux", ["new-session", "-d", "-s", session, "--", "sleep", "30"], { encoding: "utf8" });
		try {
			await withEnv({ PI_SUBAGENT_MODE: "session", TMUX: undefined }, async () => {
				const run = shared.readMetadata(runDir);
				assert.equal(shared.runAlive(run), true, HINT);
				await shared.suspendOrKillRuns([run], { killOnQuit: true });
				assert.equal(existsSync(runDir), false, "kill-on-quit must remove the run dir");
			});
		} finally {
			spawnSync("tmux", ["kill-session", "-t", session]);
		}
	});
}));
