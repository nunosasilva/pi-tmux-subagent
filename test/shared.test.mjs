import { test } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

// shared.ts is TypeScript; this box's Node cannot strip types, so load it through
// jiti from the newest installed pi release (override with PI_JITI_PATH).
const require = createRequire(import.meta.url);
function findJiti() {
	if (process.env.PI_JITI_PATH) return process.env.PI_JITI_PATH;
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	const releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	for (const release of releases) {
		const candidate = join(releasesDir, release, "node_modules", "jiti");
		try {
			require.resolve(candidate);
			return candidate;
		} catch {
			// Try the next release.
		}
	}
	throw new Error("jiti not found in any installed pi release; set PI_JITI_PATH");
}
const { createJiti } = require(findJiti());
const jiti = createJiti(import.meta.url, { interopDefault: true });
const shared = await jiti.import("../shared.ts");

function tmpRunDir() {
	return mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
}

function validMetadata(runDir, overrides = {}) {
	const now = new Date().toISOString();
	return {
		version: 2,
		runDir,
		sessionFile: join(runDir, "session.jsonl"),
		cwd: runDir,
		provider: "test",
		model: "test-model",
		thinking: "medium",
		state: "idle",
		hasStarted: true,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function withCleanup(fn) {
	return async (t) => {
		const dirs = [];
		try {
			await fn(dirs);
		} finally {
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		}
	};
}

test("readMetadata rejects metadata missing required fields", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	const metadata = validMetadata(dir);
	delete metadata.provider;
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(metadata));
	assert.equal(shared.readMetadata(dir), undefined);
}));

test("readMetadata accepts valid metadata", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir)));
	const metadata = shared.readMetadata(dir);
	assert.ok(metadata);
	assert.equal(metadata.provider, "test");
}));

test("updateMetadata preserves fields and breaks a stale lock", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir, { name: "first" })));
	// Stale lock: owner pid is dead and the owner file is old.
	const lockDir = join(dir, ".lock");
	mkdirSync(lockDir);
	writeFileSync(join(lockDir, "owner"), "999999 nonce 1");
	const old = new Date(Date.now() - 60_000);
	utimesSync(join(lockDir, "owner"), old, old);
	const updated = shared.updateMetadata(dir, { name: "second" });
	assert.ok(updated);
	assert.equal(updated.name, "second");
	assert.equal(shared.readMetadata(dir).name, "second");
}));

test("updateMetadata returns undefined for a missing run dir", withCleanup(async () => {
	const dir = join(tmpdir(), `pi-subagent-test-missing-${process.pid}`);
	assert.equal(shared.updateMetadata(dir, { name: "x" }), undefined);
}));

test("a live holder blocks a second writer", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir)));
	// Simulate a live holder: own pid, fresh timestamp, fresh lock directory.
	const lockDir = join(dir, ".lock");
	mkdirSync(lockDir);
	writeFileSync(join(lockDir, "owner"), `${process.pid} nonce ${Date.now()}`);
	assert.throws(() => shared.updateMetadata(dir, { name: "x" }), /Timed out/);
}));

test("a lock with no owner file is not stolen while fresh", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir)));
	// The holder is between mkdir and writeFileSync: no owner file yet.
	mkdirSync(join(dir, ".lock"));
	assert.throws(() => shared.updateMetadata(dir, { name: "x" }), /Timed out/);
}));

test("effectiveRunState keeps error runs as error when dead", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	const metadata = validMetadata(dir, { state: "error", error: "boom" });
	process.env.PI_SUBAGENT_MODE = "session";
	try {
		assert.equal(shared.effectiveRunState(metadata, new Set()), "error");
	} finally {
		delete process.env.PI_SUBAGENT_MODE;
	}
}));

test("effectiveRunState normalizes a dead busy run to exited", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	const metadata = validMetadata(dir, { state: "busy" });
	process.env.PI_SUBAGENT_MODE = "session";
	try {
		assert.equal(shared.effectiveRunState(metadata, new Set()), "exited");
	} finally {
		delete process.env.PI_SUBAGENT_MODE;
	}
}));

test("pendingInbox ignores stale messages", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	const inbox = join(dir, "inbox");
	mkdirSync(inbox);
	const stale = join(inbox, "stale.json");
	writeFileSync(stale, JSON.stringify({ message: "old", delivery: "auto" }));
	const old = new Date(Date.now() - 120_000);
	utimesSync(stale, old, old);
	assert.equal(shared.pendingInbox(dir, shared.PENDING_INBOX_MAX_AGE_MS), false);
	const fresh = join(inbox, "fresh.json");
	writeFileSync(fresh, JSON.stringify({ message: "new", delivery: "auto" }));
	assert.equal(shared.pendingInbox(dir), true);
}));

test("concurrent writers preserve both fields (probabilistic smoke test)", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir)));
	const { spawn } = await import("node:child_process");
	// Two workers, one writing name and the other error, overlapping. This is a
	// probabilistic smoke test: a missing lock is only sometimes caught. The
	// deterministic lock regression tests are the live-holder and no-owner-file tests.
	const workerName = `
		const { createJiti } = require(process.env.PI_JITI_PATH);
		const jiti = createJiti(process.cwd() + "/test/x.mjs", { interopDefault: true });
		(async () => {
			const shared = await jiti.import("../shared.ts");
			for (let i = 0; i < 60; i++) shared.updateMetadata(process.env.PI_TEST_DIR, { name: "n" + i });
		})();
	`;
	const workerError = `
		const { createJiti } = require(process.env.PI_JITI_PATH);
		const jiti = createJiti(process.cwd() + "/test/x.mjs", { interopDefault: true });
		(async () => {
			const shared = await jiti.import("../shared.ts");
			for (let i = 0; i < 60; i++) shared.updateMetadata(process.env.PI_TEST_DIR, { error: "e" + i });
		})();
	`;
	const env = { ...process.env, PI_JITI_PATH: findJiti(), PI_TEST_DIR: dir };
	const runWorker = (code) =>
		new Promise((resolve, reject) => {
			const child = spawn(process.execPath, ["-e", code], { env });
			let stderr = "";
			child.stderr.on("data", (chunk) => (stderr += chunk));
			child.on("error", reject);
			child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
		});
	await Promise.all([runWorker(workerName), runWorker(workerError)]);
	const final = shared.readMetadata(dir);
	assert.ok(final.name, "name should survive");
	assert.ok(final.error, "error should survive");
}));

test("waitForRunShutdown returns true for an exited run", withCleanup(async (dirs) => {
	const dir = tmpRunDir();
	dirs.push(dir);
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir, { state: "exited" })));
	assert.equal(await shared.waitForRunShutdown(dir, 100), true);
}));
