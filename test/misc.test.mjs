// assistantText, transcript readers, config, session format version, isValidPaneId/isValidRunName.
import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	shared,
	config,
	withEnv,
	sessionFileWith,
	sessionEntry,
	assistantMessage,
	userMessage,
} from "./harness.mjs";

test("assistantText joins text blocks and ignores others", () => {
	const message = {
		role: "assistant",
		content: [
			{ type: "text", text: "first" },
			{ type: "thinking", text: "ignored" },
			{ type: "text", text: "second" },
			{ type: "toolCall", name: "x" },
		],
	};
	assert.equal(shared.assistantText(message), "first\nsecond");
});

test("assistantText falls back to errorMessage and to a placeholder", () => {
	assert.equal(shared.assistantText({ role: "assistant", content: [], errorMessage: "boom" }), "boom");
	assert.equal(shared.assistantText({ role: "assistant", content: [] }), "(no response text)");
	assert.equal(shared.assistantText({ role: "assistant", content: "not-an-array", errorMessage: "boom" }), "boom");
});

test("readLastMessageEntry ignores bookkeeping entries and selects the active branch", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-misc-"));
	try {
		const sessionFile = join(dir, "session.jsonl");
		writeFileSync(sessionFile, sessionFileWith(3, [
			sessionEntry("u1", null, "message", userMessage("task")),
			sessionEntry("a1", "u1", "message", assistantMessage("old branch")),
			sessionEntry("u2", "a1", "message", userMessage("new branch")),
			sessionEntry("a2", "u2", "message", assistantMessage("new branch answer")),
			sessionEntry("b1", "a2", "thinking_level_change"),
		]));
		const last = shared.readLastMessageEntry(sessionFile);
		assert.ok(last);
		assert.equal(last.id, "a2");
		assert.equal(last.message.content[0].text, "new branch answer");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sessionFormatVersion reads the header version", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-misc-"));
	try {
		const sessionFile = join(dir, "session.jsonl");
		writeFileSync(sessionFile, sessionFileWith(3, []));
		assert.equal(shared.sessionFormatVersion(sessionFile), 3);
		writeFileSync(sessionFile, "not json\n");
		assert.equal(shared.sessionFormatVersion(sessionFile), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isValidPaneId and isValidRunName", () => {
	assert.equal(shared.isValidPaneId("%12"), true);
	assert.equal(shared.isValidPaneId("%0"), true);
	assert.equal(shared.isValidPaneId("%abc"), false);
	assert.equal(shared.isValidPaneId("%"), false);
	assert.equal(shared.isValidPaneId(""), false);
	assert.equal(shared.isValidPaneId(undefined), false);
	assert.equal(shared.isValidPaneId(12), false);

	assert.equal(shared.isValidRunName("worker"), true);
	assert.equal(shared.isValidRunName(""), false);
	assert.equal(shared.isValidRunName("  padded  "), false);
	assert.equal(shared.isValidRunName("a".repeat(65)), false);
	assert.equal(shared.isValidRunName("bad\nname"), false);
	assert.equal(shared.isValidRunName("bad\x01name"), false);
});

test("readSubagentConfig: env > project > global > default", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-config-"));
	try {
		const globalDir = join(dir, "global");
		mkdirSync(globalDir, { recursive: true });
		writeFileSync(join(globalDir, "subagent.json"), JSON.stringify({ exposure: "deferred" }));
		const projectDir = join(dir, "project");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(join(projectDir, ".pi", "subagent.json"), JSON.stringify({ exposure: "direct" }));
		await withEnv({ PI_CODING_AGENT_DIR: globalDir, PI_SUBAGENT_EXPOSURE: undefined }, async () => {
			const resolved = config.readSubagentConfig(projectDir);
			assert.equal(resolved.exposure, "direct");
			assert.equal(resolved.source, "project");
		});
		await withEnv({ PI_CODING_AGENT_DIR: globalDir, PI_SUBAGENT_EXPOSURE: undefined }, async () => {
			const resolved = config.readSubagentConfig(join(dir, "no-project"));
			assert.equal(resolved.exposure, "deferred");
			assert.equal(resolved.source, "global");
		});
		await withEnv({ PI_CODING_AGENT_DIR: globalDir, PI_SUBAGENT_EXPOSURE: "deferred" }, async () => {
			const resolved = config.readSubagentConfig(projectDir);
			assert.equal(resolved.exposure, "deferred");
			assert.equal(resolved.source, "env");
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readSubagentConfig: invalid JSON and invalid exposure fall through", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-test-config-"));
	try {
		const globalDir = join(dir, "global");
		mkdirSync(globalDir, { recursive: true });
		writeFileSync(join(globalDir, "subagent.json"), "not json");
		const projectDir = join(dir, "project");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(join(projectDir, ".pi", "subagent.json"), JSON.stringify({ exposure: "bogus" }));
		await withEnv({ PI_CODING_AGENT_DIR: globalDir, PI_SUBAGENT_EXPOSURE: undefined }, async () => {
			const resolved = config.readSubagentConfig(projectDir);
			assert.equal(resolved.exposure, "direct");
			assert.equal(resolved.source, "default");
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
