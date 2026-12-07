// Contract snapshots against the installed pi: flags we emit, thinking levels, extension API names.
import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolvePi } from "./harness.mjs";

const pi = resolvePi();
const types = pi ? { path: pi.typesPath, version: pi.typesVersion } : undefined;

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
	assert.ok(match, `could not parse --thinking line from pi ${pi.version} --help; help:\n${help}`);
	const levels = match[1].trim().replace(/,/g, "").split(/\s+/);
	assert.deepEqual(levels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("extension API names exist in types.d.ts", { skip: !types?.path }, (t) => {
	if (!types?.path) return t.skip("no pi types found");
	const content = readFileSync(types.path, "utf8");
	const names = [
		"agent_settled",
		"agent_start",
		"session_start",
		"session_shutdown",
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
		"isIdle",
		"hasUI",
		"exposure",
	];
	for (const name of names) {
		assert.ok(content.includes(name), `expected ${name} in pi ${types.version} types.d.ts`);
	}
});
