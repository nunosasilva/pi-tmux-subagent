// wait over synthetic transcripts: the transcript heuristic is the highest-value
// thing to pin, and it needs no tmux.
import { test } from "node:test";
import assert from "node:assert";
import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
	shared,
	commands,
	withAgentDir,
	withEnv,
	validMetadata,
	writeMetadata,
	sessionFileWith,
	sessionEntry,
	assistantMessage,
	userMessage,
	toolResultMessage,
} from "./harness.mjs";

async function wait(handle, sessionFile, metadataOverrides = {}) {
	let result;
	await withAgentDir(async () => {
		const runDir = join(process.env.PI_CODING_AGENT_DIR, "subagents", handle);
		const metadata = validMetadata(runDir, {
			state: "exited",
			sessionFile,
			...metadataOverrides,
		});
		writeMetadata(runDir, metadata);
		const context = { sessionId: "parent", sessionFile: "/dev/null", cwd: runDir };
		try {
			result = await commands.runSubagentCommand(["wait", handle, "--timeout", "1"], context);
		} catch (error) {
			result = { output: error.message, ok: false, threw: true };
		}
	});
	return result;
}

test("wait: complete turn is accepted", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
	writeFileSync(sessionFile, sessionFileWith(3, [
		sessionEntry("u1", null, "message", userMessage("task")),
		sessionEntry("a1", "u1", "message", assistantMessage("all done")),
	]));
	const result = await wait("aaa111", sessionFile);
	assert.equal(result.ok, true, result.output);
	assert.match(result.output, /all done/);
	rmSync(sessionFile, { force: true });
});

test("wait: max-tokens turn is accepted", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
	writeFileSync(sessionFile, sessionFileWith(3, [
		sessionEntry("u1", null, "message", userMessage("task")),
		sessionEntry("a1", "u1", "message", assistantMessage("truncated but final", "length")),
	]));
	const result = await wait("bbb222", sessionFile);
	assert.equal(result.ok, true, result.output);
	assert.match(result.output, /truncated but final/);
	rmSync(sessionFile, { force: true });
});

test("wait: refusal turn returns ok:false with the text", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
	writeFileSync(sessionFile, sessionFileWith(3, [
		sessionEntry("u1", null, "message", userMessage("task")),
		sessionEntry("a1", "u1", "message", assistantMessage("refused", "error")),
	]));
	const result = await wait("ccc333", sessionFile);
	assert.equal(result.ok, false, result.output);
	assert.match(result.output, /refused/);
	rmSync(sessionFile, { force: true });
});

test("wait: died mid-turn (trailing toolResult) is rejected", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
	writeFileSync(sessionFile, sessionFileWith(3, [
		sessionEntry("u1", null, "message", userMessage("task")),
		sessionEntry("a1", "u1", "message", assistantMessage("working", "toolUse")),
		sessionEntry("t1", "a1", "message", toolResultMessage("result")),
	]));
	const result = await wait("ddd444", sessionFile);
	assert.equal(result.ok, false, result.output);
	assert.match(result.output, /exited before finishing/);
	rmSync(sessionFile, { force: true });
});

test("wait: non-message tail entries are ignored (thinking_level_change, model_change, label, custom, usage, session, future)", async () => {
	for (const tailType of ["thinking_level_change", "model_change", "label", "custom", "usage", "session", "future_entry"]) {
		const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
		writeFileSync(sessionFile, sessionFileWith(3, [
			sessionEntry("u1", null, "message", userMessage("task")),
			sessionEntry("a1", "u1", "message", assistantMessage("all done")),
			sessionEntry("b1", "a1", tailType),
		]));
		const result = await wait("eee555", sessionFile);
		assert.equal(result.ok, true, `${tailType}: ${result.output}`);
		assert.match(result.output, /all done/);
		rmSync(sessionFile, { force: true });
	}
});

test("wait: a user message after the assistant rejects", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
	writeFileSync(sessionFile, sessionFileWith(3, [
		sessionEntry("u1", null, "message", userMessage("task")),
		sessionEntry("a1", "u1", "message", assistantMessage("working")),
		sessionEntry("u2", "a1", "message", userMessage("follow-up")),
	]));
	const result = await wait("fff666", sessionFile);
	assert.equal(result.ok, false, result.output);
	assert.match(result.output, /exited before finishing/);
	rmSync(sessionFile, { force: true });
});

test("wait: aborted turn returns ok:false with the text", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}.jsonl`);
	writeFileSync(sessionFile, sessionFileWith(3, [
		sessionEntry("u1", null, "message", userMessage("task")),
		sessionEntry("a1", "u1", "message", assistantMessage("aborted", "aborted")),
	]));
	const result = await wait("ggg777", sessionFile);
	assert.equal(result.ok, false, result.output);
	assert.match(result.output, /aborted/);
	rmSync(sessionFile, { force: true });
});

test("wait: missing session file on the exited path is rejected", async () => {
	const sessionFile = join(tmpdir(), `pi-subagent-test-session-${process.pid}-missing.jsonl`);
	const result = await wait("hhh888", sessionFile);
	assert.equal(result.ok, false, result.output);
	assert.match(result.output, /exited before finishing/);
});

test("wait: bad handle throws Invalid subagent handle", async () => {
	await withAgentDir(async () => {
		const context = { sessionId: "parent", sessionFile: "/dev/null", cwd: "/tmp" };
		await assert.rejects(
			commands.runSubagentCommand(["wait", "../etc", "--timeout", "1"], context),
			/Invalid subagent handle/,
		);
	});
});

test("wait: unknown handle throws Unknown subagent", async () => {
	await withAgentDir(async () => {
		const context = { sessionId: "parent", sessionFile: "/dev/null", cwd: "/tmp" };
		await assert.rejects(
			commands.runSubagentCommand(["wait", "abc123", "--timeout", "1"], context),
			/Unknown subagent/,
		);
	});
});
