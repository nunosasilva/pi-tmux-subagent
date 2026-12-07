// Command-level tests: parse and validation paths that don't need a live run.
import { test } from "node:test";
import assert from "node:assert";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commands, shared, withAgentDir, withEnv, withTmuxTmpDir, tmuxAvailable, validMetadata, writeMetadata } from "./harness.mjs";

async function fixtureRun(fn, overrides = {}) {
	await withAgentDir(async (root) => {
		const dir = join(root, "subagents", "abc123");
		mkdirSync(dir, { recursive: true });
		writeMetadata(dir, validMetadata(dir, overrides));
		await fn("abc123");
	});
}

test("send: the -- escape passes a leading-dash message through literally", async () => {
	await fixtureRun(async (handle) => {
		// Parse succeeds (no "Unknown send argument"); the run is not alive, so the
		// command fails later with "is not running".
		await assert.rejects(
			commands.runSubagentCommand(["send", handle, "--", "--weird"], { cwd: "/tmp" }),
			/is not running/,
		);
	});
});

test("send: an unknown flag still fails with Unknown send argument", async () => {
	await fixtureRun(async (handle) => {
		await assert.rejects(
			commands.runSubagentCommand(["send", handle, "--bogus", "hi"], { cwd: "/tmp" }),
			/Unknown send argument/,
		);
	});
});

test("rename: a 65-character name is rejected", async () => {
	await fixtureRun(async (handle) => {
		await assert.rejects(
			commands.runSubagentCommand(["rename", handle, "x".repeat(65)], { cwd: "/tmp" }),
			/1 to 64 characters/,
		);
	});
});

test("rename: a valid name is persisted", async () => {
	await fixtureRun(async (handle) => {
		const result = await commands.runSubagentCommand(["rename", handle, "renamed"], { cwd: "/tmp" });
		assert.match(result.output, /Renamed renamed/);
		const dir = join(shared.getRunsDir(), handle);
		assert.equal(shared.readMetadata(dir).name, "renamed");
	});
});

test("status: a dead pane in pane mode reports exited with no attach line", { skip: !tmuxAvailable() }, withTmuxTmpDir(async () => {
	await fixtureRun(async (handle) => {
		await withEnv({ PI_SUBAGENT_MODE: "pane" }, async () => {
			const result = await commands.runSubagentCommand(["status", handle], { cwd: "/tmp" });
			assert.match(result.output, /exited/);
			assert.doesNotMatch(result.output, /Attach:/);
		});
	}, { state: "busy", paneId: "%999" });
}));
