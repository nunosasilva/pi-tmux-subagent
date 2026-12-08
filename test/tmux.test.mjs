// tmux-version-sensitive tests, isolated with TMUX_TMPDIR so they never touch the real server.
import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shared, commands, withAgentDir, withEnv, withTmuxTmpDir, tmuxAvailable, validMetadata, writeMetadata } from "./harness.mjs";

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

test("paneExists: a pane retained by remain-on-exit is not alive", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	// With remain-on-exit, an exited pane stays listed with pane_dead=1. It has no process
	// behind it, so runAlive must not report the run as still alive. The session has to exist
	// before the option is set: on a fresh server, setting it would create and immediately
	// tear down a server (no sessions), losing the option.
	const created = spawnSync("tmux", ["new-session", "-d", "-s", "dying", "-P", "-F", "#{pane_id}", "--", "sleep", "2"], { encoding: "utf8" });
	assert.equal(created.status, 0, created.stderr);
	const paneId = created.stdout.trim();
	spawnSync("tmux", ["set-option", "-g", "remain-on-exit", "on"]);
	assert.equal(shared.paneExists(paneId), true, "pane is alive while its process runs");
	await new Promise((resolveDelay) => setTimeout(resolveDelay, 2400));
	const panes = spawnSync("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_dead}"], { encoding: "utf8" }).stdout.trim();
	assert.equal(panes, `${paneId} 1`, "pane should still be listed and marked dead");
	assert.equal(shared.paneExists(paneId), false, "a dead pane must not count as alive");
}));

test("session lifecycle: new-session, list-sessions, has-session, kill-session", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	spawnSync("tmux", ["new-session", "-d", "-s", "isolated"]);
	const sessions = shared.listTmuxSessions();
	assert.ok(sessions.has("isolated"));
	assert.equal(shared.tmuxSessionExists("isolated"), true);
	spawnSync("tmux", ["kill-session", "-t", "isolated"]);
	assert.equal(shared.tmuxSessionExists("isolated"), false);
}));

test("waitForRunGone: false while the session is alive, true once it is killed", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	const runDir = mkdtempSync(join(tmpdir(), "gone-"));
	const metadata = validMetadata(runDir);
	const session = `pi-subagent-${runDir.split("/").pop()}`;
	const created = spawnSync("tmux", ["new-session", "-d", "-s", session, "--", "sleep", "30"], { encoding: "utf8" });
	assert.equal(created.status, 0, created.stderr);
	try {
		await withEnv({ PI_SUBAGENT_MODE: "session", TMUX: undefined }, async () => {
			// A live session is never reported gone, even after the timeout.
			assert.equal(await shared.waitForRunGone(metadata, 200), false);
			spawnSync("tmux", ["kill-session", "-t", session]);
			assert.equal(await shared.waitForRunGone(metadata, 1000), true);
		});
	} finally {
		spawnSync("tmux", ["kill-session", "-t", session]);
		rmSync(runDir, { recursive: true, force: true });
	}
}));

// The regression this guards: a child killed by signal never records its own exit (tmux
// destroys the terminal, pi's terminal-lost path beats session_shutdown), so anything that
// waits for `state: "exited"` times out on every kill. stop() must decide on liveness.
test("stop removes the run dir when the killed child never records its exit", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		writeMetadata(runDir, validMetadata(runDir, { state: "busy" }));
		const session = `pi-subagent-${handle}`;
		// A stand-in child that never writes metadata, exactly like a signal-killed pi.
		const created = spawnSync("tmux", ["new-session", "-d", "-s", session, "--", "sleep", "30"], { encoding: "utf8" });
		assert.equal(created.status, 0, created.stderr);
		try {
			await withEnv({ PI_SUBAGENT_MODE: "session", TMUX: undefined }, async () => {
				assert.equal(shared.runAlive(shared.readMetadata(runDir)), true, "fixture child must look alive");
				const result = await commands.runSubagentCommand(["stop", handle], { cwd: runDir });
				assert.match(result.output, /^Stopped abc123/);
				assert.doesNotMatch(result.output, /still/, "must not report a timeout for a dead child");
				assert.equal(existsSync(runDir), false, "run dir must be removed");
			});
		} finally {
			spawnSync("tmux", ["kill-session", "-t", session]);
		}
	});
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

test("stop in pane mode removes the run dir when the child never records its exit", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const handle = "abc123";
		const runDir = join(root, "subagents", handle);
		// A stand-in pane whose process never writes metadata, like a signal-killed pi.
		const created = spawnSync("tmux", ["new-session", "-d", "-s", "holder", "-P", "-F", "#{pane_id}", "--", "sleep", "30"], { encoding: "utf8" });
		assert.equal(created.status, 0, created.stderr);
		const paneId = created.stdout.trim();
		writeMetadata(runDir, validMetadata(runDir, { state: "busy", paneId }));
		try {
			await withEnv({ PI_SUBAGENT_MODE: "pane", TMUX: undefined }, async () => {
				assert.equal(shared.runAlive(shared.readMetadata(runDir)), true, "fixture pane must look alive");
				const result = await commands.runSubagentCommand(["stop", handle], { cwd: runDir });
				assert.match(result.output, /^Stopped abc123/);
				assert.doesNotMatch(result.output, /still/, "must not report a timeout for a dead pane");
				assert.equal(existsSync(runDir), false, "run dir must be removed");
				assert.equal(shared.paneExists(paneId), false, "pane must be gone");
			});
		} finally {
			spawnSync("tmux", ["kill-session", "-t", "holder"]);
		}
	});
}));

test("firstAlivePane: skips dead panes and surviving runs, all dead yields undefined", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await withAgentDir(async (root) => {
		const a = spawnSync("tmux", ["new-session", "-d", "-s", "holder-a", "-P", "-F", "#{pane_id}", "--", "sleep", "30"], { encoding: "utf8" });
		assert.equal(a.status, 0, a.stderr);
		const paneA = a.stdout.trim();
		const b = spawnSync("tmux", ["new-session", "-d", "-s", "holder-b", "-P", "-F", "#{pane_id}", "--", "sleep", "30"], { encoding: "utf8" });
		assert.equal(b.status, 0, b.stderr);
		const paneB = b.stdout.trim();
		const runDirA = join(root, "subagents", "oldrun1");
		const runDirB = join(root, "subagents", "newrun2");
		writeMetadata(runDirA, validMetadata(runDirA, { paneId: paneA, parentSessionId: "parent", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }));
		writeMetadata(runDirB, validMetadata(runDirB, { paneId: paneB, parentSessionId: "parent", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }));
		try {
			// Both alive: the oldest run owns the pane slot.
			assert.equal(shared.firstAlivePane("parent"), paneA);
			spawnSync("tmux", ["kill-session", "-t", "holder-a"]);
			// The old run's pane is gone: the newer run answers.
			assert.equal(shared.firstAlivePane("parent"), paneB);
			spawnSync("tmux", ["kill-session", "-t", "holder-b"]);
			assert.equal(shared.firstAlivePane("parent"), undefined);
		} finally {
			spawnSync("tmux", ["kill-session", "-t", "holder-a"]);
			spawnSync("tmux", ["kill-session", "-t", "holder-b"]);
		}
	});
}));
