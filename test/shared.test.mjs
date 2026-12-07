import { test } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// shared.ts is TypeScript; this box's Node cannot strip types, so load it through
// jiti from the installed pi release (override with PI_JITI_PATH).
const require = createRequire(import.meta.url);
const jitiPath =
	process.env.PI_JITI_PATH ||
	join(process.env.HOME, ".pi/agent/install/releases/1.8.0/node_modules/jiti");
const { createJiti } = require(jitiPath);
const jiti = createJiti(import.meta.url, { interopDefault: true });
const shared = await jiti.import("../shared.ts");

function tmpRunDir() {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
	return dir;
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

test("readMetadata rejects metadata missing required fields", () => {
	const dir = tmpRunDir();
	const metadata = validMetadata(dir);
	delete metadata.provider;
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(metadata));
	assert.equal(shared.readMetadata(dir), undefined);
	rmSync(dir, { recursive: true, force: true });
});

test("readMetadata accepts valid metadata", () => {
	const dir = tmpRunDir();
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir)));
	const metadata = shared.readMetadata(dir);
	assert.ok(metadata);
	assert.equal(metadata.provider, "test");
	rmSync(dir, { recursive: true, force: true });
});

test("updateMetadata preserves fields and breaks a stale lock", () => {
	const dir = tmpRunDir();
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir, { name: "first" })));
	// Stale lock: owner pid is dead and the owner file is old.
	const lockDir = join(dir, ".lock");
	mkdirSync(lockDir);
	writeFileSync(join(lockDir, "owner"), "999999 1");
	const old = new Date(Date.now() - 60_000);
	utimesSync(join(lockDir, "owner"), old, old);
	const updated = shared.updateMetadata(dir, { name: "second" });
	assert.ok(updated);
	assert.equal(updated.name, "second");
	assert.equal(shared.readMetadata(dir).name, "second");
	rmSync(dir, { recursive: true, force: true });
});

test("effectiveRunState keeps error runs as error when dead", () => {
	const dir = tmpRunDir();
	const metadata = validMetadata(dir, { state: "error", error: "boom" });
	// Session mode with an unknown handle: the tmux session does not exist.
	process.env.PI_SUBAGENT_MODE = "session";
	assert.equal(shared.effectiveRunState(metadata, new Set()), "error");
	delete process.env.PI_SUBAGENT_MODE;
	rmSync(dir, { recursive: true, force: true });
});

test("effectiveRunState normalizes a dead busy run to exited", () => {
	const dir = tmpRunDir();
	const metadata = validMetadata(dir, { state: "busy" });
	process.env.PI_SUBAGENT_MODE = "session";
	assert.equal(shared.effectiveRunState(metadata, new Set()), "exited");
	delete process.env.PI_SUBAGENT_MODE;
	rmSync(dir, { recursive: true, force: true });
});

test("pendingInbox ignores stale messages", () => {
	const dir = tmpRunDir();
	const inbox = join(dir, "inbox");
	mkdirSync(inbox);
	const stale = join(inbox, "stale.json");
	writeFileSync(stale, JSON.stringify({ message: "old", delivery: "auto" }));
	const old = new Date(Date.now() - 120_000);
	utimesSync(stale, old, old);
	assert.equal(shared.pendingInbox(dir), false);
	const fresh = join(inbox, "fresh.json");
	writeFileSync(fresh, JSON.stringify({ message: "new", delivery: "auto" }));
	assert.equal(shared.pendingInbox(dir), true);
	rmSync(dir, { recursive: true, force: true });
});

test("waitForRunShutdown returns true for an exited run", async () => {
	const dir = tmpRunDir();
	writeFileSync(join(dir, "metadata.json"), JSON.stringify(validMetadata(dir, { state: "exited" })));
	assert.equal(await shared.waitForRunShutdown(dir, 100), true);
	rmSync(dir, { recursive: true, force: true });
});
