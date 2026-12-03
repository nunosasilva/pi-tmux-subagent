import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export type RunState = "starting" | "busy" | "idle" | "exited" | "error";

export interface RunMetadata {
	version: 2;
	name?: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	runDir: string;
	sessionFile: string;
	cwd: string;
	provider: string;
	model: string;
	thinking: string;
	/** When this run lives in the parent's tmux window, the pane it lives in. */
	paneId?: string;
	/** Extra pi CLI flags (tools, isolation) reused when the run is relaunched. */
	launchArgs?: string[];
	/** Set by the parent when it stops the child on quit or session switch; the child is relaunched on resume. */
	suspended?: boolean;
	state: RunState;
	hasStarted: boolean;
	createdAt: string;
	updatedAt: string;
	error?: string;
}

export interface InboxMessage {
	message: string;
	delivery: "auto" | "followUp";
}

interface SessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
}

interface AssistantMessage {
	role: "assistant";
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

interface AssistantEntry extends SessionEntry {
	type: "message";
	message: AssistantMessage;
}

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function getRunsDir(): string {
	return join(getAgentDir(), "subagents");
}

export function metadataPath(runDir: string): string {
	return join(runDir, "metadata.json");
}

export function inboxDir(runDir: string): string {
	return join(runDir, "inbox");
}

export function isValidRunName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		value.trim() === value &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

/** A run is identified by its directory name; the handle is not stored separately. */
export function runHandle(runDir: string): string {
	return basename(runDir);
}

/**
 * How a run is hosted. "pane": a vertical (side-by-side) pane in the parent Pi session's
 * tmux window, used when the parent runs inside tmux. "session": the original behavior,
 * one dedicated tmux session per run.
 */
export type RunMode = "pane" | "session";

export function runMode(): RunMode {
	const override = process.env.PI_SUBAGENT_MODE?.trim().toLowerCase();
	if (override === "pane" || override === "session") return override;
	return process.env.TMUX ? "pane" : "session";
}

/** Pane ids look like "%12"; anything else is treated as absent, never as a target. */
export function isValidPaneId(id: unknown): id is string {
	return typeof id === "string" && /^%[0-9]+$/.test(id);
}

/** True when the pane named by `paneId` still exists on the tmux server. */
export function paneExists(paneId: unknown): boolean {
	if (!isValidPaneId(paneId)) return false;
	return spawnSync("tmux", ["display-message", "-p", "-t", paneId, "#{pane_id}"], { stdio: ["ignore", "ignore", "ignore"] }).status === 0;
}

/** Kill whatever is left of a run, then delete its directory. */
function discardRun(runDir: string): void {
	const metadata = readMetadata(runDir);
	if (metadata) killRunProcess(metadata);
	else {
		// Metadata is gone but the run may still exist; only a session-mode run is guessable here.
		const session = tmuxSessionForHandle(basename(runDir));
		if (tmuxSessionExists(session)) spawnSync("tmux", ["kill-session", "-t", session], { stdio: "ignore" });
	}
	removeRunDir(runDir);
}

export function runTmuxSession(metadata: RunMetadata): string {
	return tmuxSessionForHandle(runHandle(metadata.runDir));
}

/** The tmux target that identifies this run's terminal (pane id in pane mode, session otherwise). */
export function runTmuxTarget(metadata: RunMetadata): string {
	return runMode() === "pane" && isValidPaneId(metadata.paneId) ? metadata.paneId : runTmuxSession(metadata);
}

export function runAlive(metadata: RunMetadata, sessions?: ReadonlySet<string>): boolean {
	if (runMode() === "pane") return paneExists(metadata.paneId);
	return (sessions ?? listTmuxSessions()).has(runTmuxSession(metadata));
}

/** Kill the process behind a run. Pane mode kills the pane; session mode kills the session. */
export function killRunProcess(metadata: RunMetadata): void {
	if (runMode() === "pane" && isValidPaneId(metadata.paneId)) {
		spawnSync("tmux", ["kill-pane", "-t", metadata.paneId], { stdio: "ignore" });
		return;
	}
	spawnSync("tmux", ["kill-session", "-t", runTmuxSession(metadata)], { stdio: "ignore" });
}

export function runDisplayName(metadata: RunMetadata): string {
	const handle = runHandle(metadata.runDir);
	return metadata.name ? `${metadata.name} (${handle})` : handle;
}

export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const metadata = value as Partial<RunMetadata>;
		if (
			metadata.version !== 2 ||
			(metadata.name !== undefined && !isValidRunName(metadata.name)) ||
			typeof metadata.sessionFile !== "string"
		) {
			return undefined;
		}
		return { ...(metadata as RunMetadata), runDir };
	} catch {
		return undefined;
	}
}

export function writeMetadata(metadata: RunMetadata): void {
	mkdirSync(dirname(metadataPath(metadata.runDir)), { recursive: true, mode: 0o700 });
	const target = metadataPath(metadata.runDir);
	const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	const current = readMetadata(runDir);
	if (!current) return undefined;
	const next: RunMetadata = {
		...current,
		...patch,
		version: 2,
		runDir: current.runDir,
		updatedAt: new Date().toISOString(),
	};
	writeMetadata(next);
	return next;
}

export async function waitForRunShutdown(runDir: string, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const metadata = readMetadata(runDir);
		if (!metadata || metadata.state === "exited") return;
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
	}
}

export function removeRunDir(runDir: string): void {
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function tmuxSessionForHandle(handle: string): string {
	return `pi-subagent-${handle}`;
}

/**
 * Delete runs that no session can reach anymore: corrupt metadata, or a parent session that is gone.
 * Runs whose parent session still exists are kept even when their child died, because the transcript is
 * the result that session asked for.
 */
export function pruneOrphanRuns(currentSessionId: string): void {
	const root = getRunsDir();
	if (!existsSync(root)) return;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const runDir = join(root, entry.name);
		if (!existsSync(metadataPath(runDir))) continue;
		const metadata = readMetadata(runDir);
		if (!metadata) {
			// Unreachable, unless a newer plugin wrote it and would recognise its own schema.
			if (!hasNewerSchema(runDir)) discardRun(runDir);
			continue;
		}
		if (metadata.parentSessionId === currentSessionId) continue;
		// An ephemeral parent (--no-session) records no file, and nothing tells us whether it still runs.
		if (!metadata.parentSessionFile || existsSync(metadata.parentSessionFile)) continue;
		discardRun(runDir);
	}
}

function hasNewerSchema(runDir: string): boolean {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		const version = (value as { version?: unknown } | null)?.version;
		return typeof version === "number" && version > 2;
	} catch {
		return false;
	}
}

export function tmuxSessionExists(session: string): boolean {
	return spawnSync("tmux", ["has-session", "-t", session], { stdio: "ignore" }).status === 0;
}

/** All tmux session names; empty when tmux is missing, broken, or has no server running. */
export function listTmuxSessions(): ReadonlySet<string> {
	const result = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { encoding: "utf8" });
	if (result.error || result.status !== 0) return new Set();
	return new Set(result.stdout.split("\n").filter((name) => name.length > 0));
}

/** Why subagents cannot run here, or undefined when tmux is usable. */
export function tmuxUnavailableReason(): string | undefined {
	if (process.platform === "win32") {
		return "Subagents need tmux, which has no native Windows build. Run Pi inside WSL2 or on macOS/Linux.";
	}
	const probe = spawnSync("tmux", ["-V"], { encoding: "utf8", timeout: 5000 });
	const code = (probe.error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOENT") {
		return "Subagents need tmux, but it is not installed or not on PATH. Install tmux, then run /reload.";
	}
	if (probe.error) {
		return `Subagents need tmux, but tmux cannot run here: ${probe.error.message}`;
	}
	if (probe.status !== 0) {
		const detail = probe.stderr.trim() || `exit code ${probe.status}`;
		return `Subagents need tmux, but "tmux -V" failed: ${detail}`;
	}
	return undefined;
}

/** Start the child pi process for a run. `initialArgs` are only passed on first spawn. */
export function launchRun(metadata: RunMetadata, initialArgs: string[] = []): void {
	let launcher = "pi";
	const testLauncher = join(metadata.cwd, "pi-test.sh");
	try {
		accessSync(testLauncher, constants.X_OK);
		launcher = testLauncher;
	} catch {
		// Use the installed pi executable.
	}

	const childArgs = [
		"--session",
		metadata.sessionFile,
		"--provider",
		metadata.provider,
		"--model",
		metadata.model,
		"--thinking",
		metadata.thinking,
		...(metadata.launchArgs ?? []),
		...initialArgs,
	];

	if (runMode() === "pane") {
		// Pane mode: the parent is already inside tmux, so open the child as a side-by-side
		// ("vertical") pane in the current window. -d keeps focus on the parent pane.
		const result = spawnSync(
			"tmux",
			[
				"split-window",
				"-h",
				"-d",
				"-P",
				"-F",
				"#{pane_id}",
				"-c",
				metadata.cwd,
				"--",
				"env",
				`PI_SUBAGENT_RUN_DIR=${metadata.runDir}`,
				launcher,
				...childArgs,
			],
			{ encoding: "utf8" },
		);
		if (result.error) throw new Error(result.error.message);
		if (result.status !== 0) throw new Error(result.stderr.trim() || "Failed to create tmux pane");
		const paneId = result.stdout.trim();
		if (!isValidPaneId(paneId)) throw new Error(`tmux returned unexpected pane id: ${JSON.stringify(paneId)}`);
		const updated = updateMetadata(metadata.runDir, { paneId });
		if (updated) Object.assign(metadata, updated);
		return;
	}

	const result = spawnSync(
		"tmux",
		[
			"new-session",
			"-d",
			"-s",
			runTmuxSession(metadata),
			"-x",
			"120",
			"-y",
			"40",
			"-c",
			metadata.cwd,
			"--",
			"env",
			`PI_SUBAGENT_RUN_DIR=${metadata.runDir}`,
			launcher,
			...childArgs,
		],
		{ encoding: "utf8" },
	);
	if (result.error) throw new Error(result.error.message);
	if (result.status !== 0) throw new Error(result.stderr.trim() || "Failed to create tmux session");
}

export function effectiveRunState(metadata: RunMetadata, sessions?: ReadonlySet<string>): RunState {
	if (
		(metadata.state === "starting" || metadata.state === "busy" || metadata.state === "idle") &&
		!runAlive(metadata, sessions)
	) {
		return "exited";
	}
	return metadata.state;
}

export function listRuns(parentSessionId?: string): RunMetadata[] {
	const root = getRunsDir();
	if (!existsSync(root)) return [];
	const runs: RunMetadata[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metadata = readMetadata(join(root, entry.name));
		if (!metadata) continue;
		if (parentSessionId && metadata.parentSessionId !== parentSessionId) continue;
		runs.push(metadata);
	}
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function isSessionEntry(value: unknown): value is SessionEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.type === "string" &&
		typeof entry.id === "string" &&
		(entry.parentId === null || typeof entry.parentId === "string")
	);
}

function activeBranch(entries: SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	let current = entries.at(-1);
	while (current && !seen.has(current.id)) {
		branch.push(current);
		seen.add(current.id);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return branch.reverse();
}

function isAssistantEntry(entry: SessionEntry): entry is AssistantEntry {
	if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return false;
	return (entry.message as Record<string, unknown>).role === "assistant";
}

export function readLatestAssistant(sessionFile: string): AssistantMessage | undefined {
	let content: string;
	try {
		content = readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	const entries: SessionEntry[] = [];
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isSessionEntry(value)) entries.push(value);
		} catch {
			// The final JSONL record may still be in the process of being appended.
		}
	}
	return activeBranch(entries).findLast(isAssistantEntry)?.message;
}

export function assistantText(message: AssistantMessage): string {
	if (!Array.isArray(message.content)) return message.errorMessage ?? "(no response text)";
	const parts: string[] = [];
	for (const item of message.content) {
		if (typeof item !== "object" || item === null) continue;
		const block = item as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n").trim() || message.errorMessage || "(no response text)";
}
