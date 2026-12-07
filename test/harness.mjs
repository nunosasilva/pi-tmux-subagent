// Shared test harness: jiti loader, agent-dir isolation, fixture builders.
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

export function findJiti() {
	if (process.env.PI_JITI_PATH) return process.env.PI_JITI_PATH;
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	let releases;
	try {
		releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		throw new Error("jiti not found in any installed pi release; set PI_JITI_PATH");
	}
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
export const shared = await jiti.import("../shared.ts");
export const commands = await jiti.import("../commands.ts");
export const config = await jiti.import("../config.ts");

export function resolvePi() {
	// Resolve one pi artifact: the installed binary (preferred) or the newest release dir.
	try {
		const { spawnSync } = require("node:child_process");
		const probe = spawnSync("pi", ["--version"], { encoding: "utf8" });
		if (probe.status === 0) {
			const version = probe.stdout.trim();
			const types = findPiTypes(version);
			return { bin: "pi", version, typesPath: types?.path, typesVersion: types?.version };
		}
	} catch {
		// Fall through to the release directory.
	}
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	let releases;
	try {
		releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		return undefined;
	}
	for (const release of releases) {
		const bin = join(releasesDir, release, "node_modules", ".bin", "pi");
		try {
			require("node:fs").accessSync(bin);
			const types = join(releasesDir, release, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "extensions", "types.d.ts");
			return { bin, version: release, typesPath: require("node:fs").existsSync(types) ? types : undefined, typesVersion: release };
		} catch {
			// Try the next release.
		}
	}
	return undefined;
}

export function findPiRelease() {
	// Prefer the installed pi binary; fall back to the newest release's node_modules/.bin/pi.
	try {
		const { spawnSync } = require("node:child_process");
		const probe = spawnSync("pi", ["--version"], { encoding: "utf8" });
		if (probe.status === 0) return { bin: "pi", version: probe.stdout.trim() };
	} catch {
		// Fall through to the release directory.
	}
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	const releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	for (const release of releases) {
		const bin = join(releasesDir, release, "node_modules", ".bin", "pi");
		try {
			require("node:fs").accessSync(bin);
			return { bin, version: release };
		} catch {
			// Try the next release.
		}
	}
	return undefined;
}

export function findPiTypes(preferredVersion) {
	// The installed pi ships its types under the release directory. Prefer the exact version.
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	let releases;
	try {
		releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		return undefined;
	}
	const ordered = preferredVersion
		? [preferredVersion, ...releases.filter((release) => release !== preferredVersion)]
		: releases;
	for (const release of ordered) {
		const types = join(releasesDir, release, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "extensions", "types.d.ts");
		if (require("node:fs").existsSync(types)) return { path: types, version: release };
	}
	return undefined;
}

/** Run fn with PI_CODING_AGENT_DIR pointed at a fresh temp dir; restore afterwards. */
export function tmuxAvailable() {
	const { spawnSync } = require("node:child_process");
	const result = spawnSync("tmux", ["-V"], { encoding: "utf8" });
	return !result.error && result.status === 0;
}

export function withTmuxTmpDir(fn) {
	return async () => {
		const { spawnSync } = require("node:child_process");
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

export async function withAgentDir(fn) {
	const root = mkdtempSync(join(tmpdir(), "pi-subagent-test-agent-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		await fn(root);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
}

/** Run fn with env vars replaced; restore afterwards. */
export async function withEnv(vars, fn) {
	const previous = {};
	for (const key of Object.keys(vars)) {
		previous[key] = process.env[key];
		if (vars[key] === undefined) delete process.env[key];
		else process.env[key] = vars[key];
	}
	try {
		await fn();
	} finally {
		for (const key of Object.keys(vars)) {
			if (previous[key] === undefined) delete process.env[key];
			else process.env[key] = previous[key];
		}
	}
}

export function validMetadata(runDir, overrides = {}) {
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

export function writeMetadata(runDir, metadata) {
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "metadata.json"), JSON.stringify(metadata, null, 2));
}

export function writeSessionFile(sessionFile, entries) {
	mkdirSync(join(sessionFile, ".."), { recursive: true });
	const lines = entries.map((entry) => JSON.stringify(entry));
	writeFileSync(sessionFile, lines.join("\n") + "\n");
}

export function sessionEntry(id, parentId, type, message) {
	const entry = { type, id, parentId };
	if (message !== undefined) entry.message = message;
	return entry;
}

export function assistantMessage(text, stopReason = "stop") {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason,
	};
}

export function userMessage(text) {
	return { role: "user", content: [{ type: "text", text }] };
}

export function toolResultMessage(text) {
	return { role: "toolResult", content: [{ type: "text", text }] };
}

/** A synthetic session file with a header line, then the given entries. */
export function sessionFileWith(headerVersion, entries) {
	const lines = [JSON.stringify({ type: "session", version: headerVersion, id: "header", timestamp: new Date().toISOString(), cwd: "/tmp" })];
	for (const entry of entries) lines.push(JSON.stringify(entry));
	return lines.join("\n") + "\n";
}
