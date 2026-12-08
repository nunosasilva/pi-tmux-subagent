import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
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

export interface SessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
}

export interface AssistantMessage {
	role: "assistant";
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

export interface AssistantEntry extends SessionEntry {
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
 * How a run is hosted. "pane": a horizontal (stacked) pane in the parent Pi session's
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

/**
 * True when the pane named by `paneId` still exists on the tmux server and is not dead.
 * Checks membership in `list-panes` rather than `display-message`: tmux 3.6 exits 0
 * for display-message against a dead or never-existed pane, printing nothing, so the
 * status code alone is not a reliable "exists" signal.
 *
 * `remain-on-exit` keeps an exited pane listed with `pane_dead=1`; such a pane has no
 * process behind it, so it cannot host a run and must not count as alive.
 */
export function paneExists(paneId: unknown): boolean {
	if (!isValidPaneId(paneId)) return false;
	const result = spawnSync("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_dead}"], { encoding: "utf8" });
	if (result.error || result.status !== 0) return false;
	return result.stdout.split("\n").some((line) => {
		const [id, dead] = line.trim().split(/\s+/);
		return id === paneId && dead !== "1";
	});
}

/** Kill whatever is left of a run, then delete its directory. */
function discardRun(runDir: string): void {
	const metadata = readMetadata(runDir);
	if (metadata) killRunProcess(metadata);
	else if (runMode() !== "pane") {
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

/**
 * The first live subagent pane for this session: the one the later subagents split beside.
 * Pane layout is mixed on purpose: the first subagent stacks below the parent pane (-v);
 * every later subagent is split -h beside that first pane.
 * Exported for tests; not part of the public API.
 */
export function firstAlivePane(parentSessionId: string | undefined): string | undefined {
	if (!parentSessionId) return undefined;
	// listRuns is sorted by createdAt ascending.
	for (const run of listRuns(parentSessionId)) {
		if (!isValidPaneId(run.paneId)) continue;
		if (!paneExists(run.paneId)) continue;
		return run.paneId;
	}
	return undefined;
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

const VALID_STATES = new Set(["starting", "busy", "idle", "exited", "error"]);

export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const metadata = value as Partial<RunMetadata>;
		if (
			metadata.version !== 2 ||
			(metadata.name !== undefined && !isValidRunName(metadata.name)) ||
			typeof metadata.sessionFile !== "string" ||
			typeof metadata.cwd !== "string" ||
			typeof metadata.provider !== "string" ||
			typeof metadata.model !== "string" ||
			typeof metadata.thinking !== "string" ||
			typeof metadata.state !== "string" ||
			!VALID_STATES.has(metadata.state) ||
			typeof metadata.hasStarted !== "boolean" ||
			typeof metadata.createdAt !== "string" ||
			typeof metadata.updatedAt !== "string"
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

const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
// Deadline must stay well under the stale window, so a live holder is never stolen
// while it is still inside its critical section.
const LOCK_DEADLINE_MS = 2000;
const LOCK_STALE_MS = 5000;

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

// Exported for tests; not part of the public API.
export function withMetadataLock<T>(runDir: string, fn: () => T): T | undefined {
	const lockDir = join(runDir, ".lock");
	const token = `${process.pid} ${Math.random().toString(36).slice(2)} ${Date.now()}`;
	const deadline = Date.now() + LOCK_DEADLINE_MS;
	let acquired = false;
	try {
		for (;;) {
			try {
				mkdirSync(lockDir);
				try {
					writeFileSync(join(lockDir, "owner"), token, { mode: 0o600 });
				} catch (error) {
					// The owner write failed; release the lock we just created. No successor
					// can exist yet (stealing needs the stale window), so this is safe.
					rmSync(lockDir, { recursive: true, force: true });
					throw error;
				}
				acquired = true;
				break;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT") return undefined; // Run dir vanished mid-acquisition.
				if (code !== "EEXIST") throw error;
				// A stale lock is broken: owner pid is dead, or the lock directory is older
				// than LOCK_STALE_MS. A missing owner file means the holder is between
				// mkdir and write — only break when the directory itself is stale.
				let stale = false;
				try {
					const [pidText, , mtimeText] = readFileSync(join(lockDir, "owner"), "utf8").trim().split(" ");
					const pid = Number(pidText);
					const ownerMtime = Number(mtimeText);
					stale = !isProcessAlive(pid) || Date.now() - ownerMtime > LOCK_STALE_MS;
				} catch {
					try {
						stale = Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS;
					} catch {
						stale = false;
					}
				}
				if (stale) {
					rmSync(lockDir, { recursive: true, force: true });
					continue;
				}
				if (Date.now() > deadline) throw new Error("Timed out acquiring metadata lock");
				Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, 10);
			}
		}
		return fn();
	} finally {
		// Only remove the lock if we still own it; a successor may have taken over.
		if (acquired) {
			try {
				if (readFileSync(join(lockDir, "owner"), "utf8").trim() === token) {
					rmSync(lockDir, { recursive: true, force: true });
				}
			} catch {
				// Owner file gone: the lock was already broken or taken over.
			}
		}
	}
}

const REQUIRED_KEYS = ["state", "hasStarted", "sessionFile", "cwd", "provider", "model", "thinking"];

const PATCHABLE_KEYS = new Set([
	"name",
	"parentSessionId",
	"parentSessionFile",
	"sessionFile",
	"cwd",
	"provider",
	"model",
	"thinking",
	"paneId",
	"launchArgs",
	"suspended",
	"state",
	"hasStarted",
	"error",
]);

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	if (!existsSync(runDir)) return undefined;
	for (const key of Object.keys(patch)) {
		if (!PATCHABLE_KEYS.has(key)) throw new Error(`Unknown metadata field: ${key}`);
	}
	for (const key of REQUIRED_KEYS) {
		if (patch[key] === undefined && key in patch) throw new Error(`${key} must not be undefined`);
	}
	if (patch.state !== undefined && !VALID_STATES.has(patch.state)) {
		throw new Error(`Invalid state: ${patch.state}`);
	}
	return withMetadataLock(runDir, () => {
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
	});
}

/**
 * Suspend-or-kill the children of the session that is quitting. Dead runs are dropped
 * (unless suspended); live runs are marked suspended (default) or killed for good
 * (killOnQuit) and waited on liveness rather than on the child's own write, which a
 * signal-killed child never performs.
 *
 * `runs` should be the session's runs, as returned by listRuns. The function mutates
 * the run dirs it touches and leaves the input objects untouched.
 */
export async function suspendOrKillRuns(runs: RunMetadata[], { killOnQuit }: { killOnQuit: boolean }): Promise<void> {
	const stopping: RunMetadata[] = [];
	for (const run of runs) {
		if (!runAlive(run)) {
			if (!run.suspended) removeRunDir(run.runDir);
			continue;
		}
		if (!killOnQuit) {
			updateMetadata(run.runDir, { suspended: true });
		}
		killRunProcess(run);
		stopping.push(run);
	}
	const gone = await Promise.all(stopping.map((run) => waitForRunGone(run)));
	if (killOnQuit) {
		// Only drop the run dir once the process is actually gone; one that survives the
		// kill keeps its transcript and is marked so it stays inspectable.
		for (let i = 0; i < stopping.length; i++) {
			if (gone[i]) removeRunDir(stopping[i].runDir);
			else updateMetadata(stopping[i].runDir, { state: "error", error: "Child did not shut down in time" });
		}
	}
}

/**
 * Wait until the run's tmux session or pane is gone, or the timeout elapses.
 *
 * Presence in tmux is the only reliable end-of-life signal. A child killed by signal
 * cannot record its own exit: tmux destroys the terminal first, the terminal-lost path
 * races pi's shutdown, and the child's `session_shutdown` handler never runs. Measured
 * on pi 1.8.0: a graceful quit (Ctrl+D) writes `state: "exited"` in under 200ms, while
 * `tmux kill-session` never writes at all. Waiting for the child's metadata would
 * therefore always time out on every kill, in both pane and session mode.
 */
export async function waitForRunGone(metadata: RunMetadata, timeoutMs = 2000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!runAlive(metadata)) return true;
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
	}
	return !runAlive(metadata);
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
	// TEMPORARY TEST-ONLY LAUNCHER — DISABLED BY DEFAULT.
	//
	// The original integration harness supported a child launched through an executable
	// named pi-test.sh in the child's working directory (for example, to substitute the
	// real pi executable with a local test script). That hook executes arbitrary code
	// from the child's cwd, so it is intentionally commented out in this local fork.
	//
	// To use it for a testing run, restore the block below and remove this comment:
	//
	// const testLauncher = join(metadata.cwd, "pi-test.sh");
	// try {
	//   accessSync(testLauncher, constants.X_OK);
	//   launcher = testLauncher;
	// } catch {
	//   // Use the installed pi executable.
	// }
	//
	// Do NOT enable this outside a controlled test environment, and only in a cwd you trust.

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
		// Pane mode: the parent is already inside tmux. The first subagent stacks below
		// the parent pane (-v); every later subagent splits -h beside that first pane.
		const beside = firstAlivePane(metadata.parentSessionId);
		const args = [
			"split-window",
			beside ? "-h" : "-v",
			"-d",
			"-P",
			"-F",
			"#{pane_id}",
			...(beside ? ["-t", beside] : []),
			"-c",
			metadata.cwd,
			"--",
			"env",
			`PI_SUBAGENT_RUN_DIR=${metadata.runDir}`,
			launcher,
			...childArgs,
		];
		const result = spawnSync("tmux", args, { encoding: "utf8" });
		if (result.error) throw new Error(result.error.message);
		if (result.status !== 0) throw new Error(result.stderr.trim() || "Failed to create tmux pane");
		const paneId = result.stdout.trim();
		if (!isValidPaneId(paneId)) {
			// The id is unusable; do not guess a target. A leaked pane is recoverable,
			// a wrong-pane kill is not.
			throw new Error(`tmux returned unexpected pane id: ${JSON.stringify(paneId)}`);
		}
		try {
			const updated = updateMetadata(metadata.runDir, { paneId });
			if (!updated) throw new Error("metadata update failed");
			Object.assign(metadata, updated);
		} catch (error) {
			spawnSync("tmux", ["kill-pane", "-t", paneId], { stdio: "ignore" });
			throw error instanceof Error ? error : new Error(String(error));
		}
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
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runDir.localeCompare(b.runDir));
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

export function isAssistantEntry(entry: SessionEntry): entry is AssistantEntry {
	if (entry.type !== "message" || typeof entry.message !== "object" || entry.message === null) return false;
	return (entry.message as Record<string, unknown>).role === "assistant";
}

function parseSessionEntries(sessionFile: string): SessionEntry[] {
	let content: string;
	try {
		content = readFileSync(sessionFile, "utf8");
	} catch {
		return [];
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
	return activeBranch(entries);
}

/**
 * The last message entry on the active branch, ignoring bookkeeping entries (thinking_level_change,
 * model_change, label, custom, usage, session, …). A completed turn ends with an assistant message;
 * a trailing user/toolResult/bashExecution means the turn was interrupted.
 */
export function readLastMessageEntry(sessionFile: string): SessionEntry | undefined {
	const branch = parseSessionEntries(sessionFile);
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "message") return branch[i];
	}
	return undefined;
}

/** The session-file format version from the header line, or undefined when unreadable. */
export function sessionFormatVersion(sessionFile: string): number | undefined {
	let firstLine: string;
	try {
		const fd = openSync(sessionFile, "r");
		try {
			const buffer = Buffer.alloc(4096);
			const bytes = readSync(fd, buffer, 0, buffer.length, 0);
			firstLine = buffer.subarray(0, bytes).toString("utf8").split("\n", 1)[0];
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
	try {
		const value: unknown = JSON.parse(firstLine);
		const header = value as { type?: unknown; version?: unknown } | null;
		if (header?.type !== "session") return undefined;
		return typeof header.version === "number" ? header.version : undefined;
	} catch {
		return undefined;
	}
}

export function readLatestAssistant(sessionFile: string): AssistantMessage | undefined {
	return parseSessionEntries(sessionFile).findLast(isAssistantEntry)?.message;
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

/**
 * True when the inbox holds a message that was written recently (not a stale leftover).
 * The bound encodes "the child is really not running": a message older than this is
 * treated as undelivered and ignored by wait, so a finished transcript is not blocked.
 */
export const PENDING_INBOX_MAX_AGE_MS = 60_000;

export function pendingInbox(runDir: string, maxAgeMs = PENDING_INBOX_MAX_AGE_MS): boolean {
	const dir = inboxDir(runDir);
	if (!existsSync(dir)) return false;
	const now = Date.now();
	for (const file of readdirSync(dir)) {
		if (!file.endsWith(".json")) continue;
		try {
			if (now - statSync(join(dir, file)).mtimeMs <= maxAgeMs) return true;
		} catch {
			// Ignore files that vanished mid-scan.
		}
	}
	return false;
}
