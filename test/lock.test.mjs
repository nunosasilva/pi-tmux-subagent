// Lock invariants: release on owner-write failure, ownership release, stale no-owner break.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shared, validMetadata, writeMetadata } from "./harness.mjs";

test("lock is released when the owner write fails (umask trick)", async (t) => {
	if (process.platform === "win32") return t.skip("POSIX-only");
	if (process.getuid?.() === 0) return t.skip("root bypasses permissions");
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-lock-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		const previousUmask = process.umask(0o577);
		try {
			assert.throws(() => shared.updateMetadata(dir, { name: "x" }), /EACCES|permission denied/);
		} finally {
			process.umask(previousUmask);
		}
		assert.deepEqual(readdirSync(dir).filter((entry) => entry === ".lock"), [], "lock dir must be released");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a successor's lock is not removed by a stale finally", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-lock-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		const lockDir = join(dir, ".lock");
		shared.withMetadataLock(dir, () => {
			// Replace the owner file with a foreign token inside the critical section.
			writeFileSync(join(lockDir, "owner"), "foreign nonce 1");
		});
		assert.ok(statSync(lockDir).isDirectory(), "the successor's lock must survive");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a no-owner lock is broken when the directory is stale", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-lock-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		const lockDir = join(dir, ".lock");
		mkdirSync(lockDir);
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockDir, old, old);
		const updated = shared.updateMetadata(dir, { name: "x" });
		assert.ok(updated);
		assert.equal(updated.name, "x");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a live holder blocks a second writer", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-lock-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		// Simulate a live holder: own pid, fresh timestamp, fresh lock directory.
		const lockDir = join(dir, ".lock");
		mkdirSync(lockDir);
		writeFileSync(join(lockDir, "owner"), `${process.pid} nonce ${Date.now()}`);
		assert.throws(() => shared.updateMetadata(dir, { name: "x" }), /Timed out/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a lock with no owner file is not stolen while fresh", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-lock-"));
	try {
		writeMetadata(dir, validMetadata(dir));
		// The holder is between mkdir and writeFileSync: no owner file yet.
		mkdirSync(join(dir, ".lock"));
		assert.throws(() => shared.updateMetadata(dir, { name: "x" }), /Timed out/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
