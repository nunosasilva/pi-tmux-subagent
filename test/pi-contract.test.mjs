// Contract snapshots against the installed pi: flags we emit, thinking levels, extension API names.
import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { findPiRelease } from "./harness.mjs";

const pi = findPiRelease();

function piHelp() {
	const result = spawnSync(pi.bin, ["--help"], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`pi --help failed: ${result.stderr}`);
	return result.stdout;
}

test("pi --help lists every flag we emit", { skip: !pi }, () => {
	const help = piHelp();
	const emitted = [
		"--session",
		"--provider",
		"--model",
		"--thinking",
		"--tools",
		"--extension",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
	];
	for (const flag of emitted) {
		assert.ok(help.includes(flag), `expected flag ${flag} in pi ${pi.version} --help`);
	}
});

test("pi --help thinking levels match VALID_THINKING_LEVELS", { skip: !pi }, () => {
	const help = piHelp();
	const match = help.match(/--thinking <level>\s+Set thinking level:\s*([^\n]+)/);
	assert.ok(match, `could not parse --thinking line from pi ${pi.version} --help`);
	const levels = match[1].trim().replace(/,/g, "").split(/\s+/);
	assert.deepEqual(levels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("extension API names exist in types.d.ts", { skip: !pi }, () => {
	// The installed pi ships its types under the release directory.
	const release = pi.bin.includes("/install/releases/") ? pi.bin.split("/bin/pi")[0] : undefined;
	const candidates = release
		? [join(release, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "extensions", "types.d.ts")]
		: [];
	const typesPath = candidates.find((path) => existsSync(path));
	if (!typesPath) return; // No types available; skip rather than fail.
	const types = readFileSync(typesPath, "utf8");
	const names = [
		"agent_settled",
		"resources_discover",
		"setActiveTools",
		"getActiveTools",
		"getAllTools",
		"setSessionName",
		"setWidget",
		"belowEditor",
		"deliverAs",
		"deferred",
		"promptGuidelines",
		"promptSnippet",
	];
	for (const name of names) {
		assert.ok(types.includes(name), `expected ${name} in pi ${pi.version} types.d.ts`);
	}
});
