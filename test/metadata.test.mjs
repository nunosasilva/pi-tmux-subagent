// Metadata validation, patch validation, pruneOrphanRuns branches, effectiveRunState.
import { test } from "node:test";
import assert from "node:assert";
import { join } from "node:path";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { shared, withAgentDir, validMetadata, writeMetadata } from "./harness.mjs";

test("readMetadata rejects each missing/invalid field", async () => {
	const cases = [
		["version", (m) => { m.version = 1; }],
		["state", (m) => { m.state = "paused"; }],
		["hasStarted", (m) => { m.hasStarted = "yes"; }],
		["name", (m) => { m.name = "  padded  "; }],
		["sessionFile", (m) => { delete m.sessionFile; }],
		["cwd", (m) => { delete m.cwd; }],
		["provider", (m) => { delete m.provider; }],
		["model", (m) => { delete m.model; }],
		["thinking", (m) => { delete m.thinking; }],
		["createdAt", (m) => { delete m.createdAt; }],
		["updatedAt", (m) => { delete m.updatedAt; }],
	];
	for (const [label, mutate] of cases) {
		const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-meta-"));
		try {
			const metadata = validMetadata(dir);
			mutate(metadata);
			writeMetadata(dir, metadata);
			assert.equal(shared.readMetadata(dir), undefined, label);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("readMetadata accepts valid metadata and rejects non-objects", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-meta-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		assert.ok(shared.readMetadata(dir));
		writeFileSync(join(dir, "metadata.json"), "[1,2,3]");
		assert.equal(shared.readMetadata(dir), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("updateMetadata rejects an invalid state and leaves metadata untouched", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-meta-"));
	try {
		writeMetadata(dir, validMetadata(dir, { name: "before" }));
		assert.throws(() => shared.updateMetadata(dir, { state: "paused" }), /Invalid state/);
		assert.equal(shared.readMetadata(dir).name, "before");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("updateMetadata rejects an undefined required key and leaves metadata untouched", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-meta-"));
	try {
		writeMetadata(dir, validMetadata(dir, { state: "busy" }));
		assert.throws(() => shared.updateMetadata(dir, { state: undefined }), /state must not be undefined/);
		assert.throws(() => shared.updateMetadata(dir, { sessionFile: undefined }), /sessionFile must not be undefined/);
		assert.throws(() => shared.updateMetadata(dir, { thinking: undefined }), /thinking must not be undefined/);
		assert.equal(shared.readMetadata(dir).state, "busy");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("updateMetadata rejects unknown keys", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-meta-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		assert.throws(() => shared.updateMetadata(dir, { bogus: 1 }), /Unknown metadata field/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pruneOrphanRuns: corrupt metadata is deleted", async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const runDir = join(root, "subagents", "abc123");
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, "metadata.json"), "not json");
		shared.pruneOrphanRuns("parent");
		assert.equal(existsSync(runDir), false);
	});
});

test("pruneOrphanRuns: v3 metadata is kept (hasNewerSchema)", async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const runDir = join(root, "subagents", "abc123");
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, "metadata.json"), JSON.stringify({ version: 3, state: "idle" }));
		shared.pruneOrphanRuns("parent");
		assert.equal(existsSync(runDir), true);
	});
});

test("pruneOrphanRuns: current session's run is kept", async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const runDir = join(root, "subagents", "abc123");
		writeMetadata(runDir, validMetadata(runDir, { parentSessionId: "parent" }));
		shared.pruneOrphanRuns("parent");
		assert.equal(existsSync(runDir), true);
	});
});

test("pruneOrphanRuns: other session with existing parentSessionFile is kept", async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const parentFile = join(root, "parent.jsonl");
		writeFileSync(parentFile, "{}");
		const runDir = join(root, "subagents", "abc123");
		writeMetadata(runDir, validMetadata(runDir, { parentSessionId: "other", parentSessionFile: parentFile }));
		shared.pruneOrphanRuns("parent");
		assert.equal(existsSync(runDir), true);
	});
});

test("pruneOrphanRuns: ephemeral parent (no parentSessionFile) is kept", async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const runDir = join(root, "subagents", "abc123");
		writeMetadata(runDir, validMetadata(runDir, { parentSessionId: "other" }));
		shared.pruneOrphanRuns("parent");
		assert.equal(existsSync(runDir), true);
	});
});

test("pruneOrphanRuns: other session with missing parentSessionFile is deleted", async () => {
	await withAgentDir(async () => {
		const root = process.env.PI_CODING_AGENT_DIR;
		const runDir = join(root, "subagents", "abc123");
		writeMetadata(runDir, validMetadata(runDir, {
			parentSessionId: "other",
			parentSessionFile: join(root, "gone.jsonl"),
		}));
		shared.pruneOrphanRuns("parent");
		assert.equal(existsSync(runDir), false);
	});
});

test("effectiveRunState: dead error stays error, dead busy/idle/starting normalize to exited", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-meta-"));
	try {
		const env = { ...process.env, PI_SUBAGENT_MODE: "session" };
		delete env.TMUX;
		for (const [state, expected] of [
			["error", "error"],
			["starting", "exited"],
			["busy", "exited"],
			["idle", "exited"],
			["exited", "exited"],
		]) {
			process.env.PI_SUBAGENT_MODE = "session";
			const previousTmux = process.env.TMUX;
			delete process.env.TMUX;
			try {
				const metadata = validMetadata(dir, { state });
				assert.equal(shared.effectiveRunState(metadata, new Set()), expected, state);
			} finally {
				if (previousTmux !== undefined) process.env.TMUX = previousTmux;
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
