/**
 * Built-in `builtin:bg-tasks` extension: detached background shell task runner with bounded output
 * buffering, reactive completion wakeups (no sleep-polling), compact TUI rendering, and guaranteed
 * process-tree cleanup on session shutdown.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI, ToolDefinition } from "../../core/extensions/types.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	sanitizeBinaryOutput,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";

const MAX_RECURSION_DEPTH = 1;
const MAX_BUFFER_BYTES = 128 * 1024;
const MAX_BUFFER_LINES = 1000;
const DEFAULT_TAIL_LINES = 40;
const DEFAULT_WAIT_TIMEOUT_SEC = 60;

export type BackgroundTaskStatus = "running" | "exited" | "killed" | "failed";

export interface BackgroundTaskSnapshot {
	taskId: string;
	label: string;
	command: string;
	cwd: string;
	pid?: number;
	isDaemon: boolean;
	notifyOnExit: boolean;
	status: BackgroundTaskStatus;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	startedAt: number;
	finishedAt?: number;
	elapsedMs: number;
	logPath: string;
	lineCount: number;
	tail: string;
}

interface ManagedBackgroundTask {
	taskId: string;
	label: string;
	command: string;
	cwd: string;
	child: ChildProcess;
	pid?: number;
	isDaemon: boolean;
	notifyOnExit: boolean;
	status: BackgroundTaskStatus;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	startedAt: number;
	finishedAt?: number;
	logPath: string;
	logStream?: WriteStream;
	chunks: string[];
	bufferBytes: number;
	lineCount: number;
	settledResolvers: Array<(snapshot: BackgroundTaskSnapshot) => void>;
}

const BG_TASK_TOP_RULES = [
	"BACKGROUND SHELL TASKS: Use `bg_task(action: 'start')` for long-running builds, full test suites, installs, watchers, or dev servers (`isDaemon: true`) so you can keep reading/editing in parallel. Non-daemon tasks notify you automatically on completion — never `sleep`-poll in `bash`.",
] as const;

const BgTaskParams = Type.Object({
	action: Type.Union(
		[Type.Literal("start"), Type.Literal("status"), Type.Literal("list"), Type.Literal("wait"), Type.Literal("stop")],
		{ description: "Action: start a background command, inspect status/logs, list all, wait, or stop" },
	),
	command: Type.Optional(Type.String({ description: "Shell command to run (required for action='start')" })),
	cwd: Type.Optional(Type.String({ description: "Working directory override for action='start'" })),
	label: Type.Optional(Type.String({ description: "Short human-readable label (e.g. 'dev server', 'unit tests')" })),
	isDaemon: Type.Optional(
		Type.Boolean({
			description: "True for long-running servers/watchers that stay alive until stopped (default: false)",
		}),
	),
	notifyOnExit: Type.Optional(
		Type.Boolean({
			description:
				"Wake up the agent automatically when the task exits (default: true for non-daemons, false for daemons)",
		}),
	),
	taskId: Type.Optional(Type.String({ description: "Background task ID for status/wait/stop" })),
	tailLines: Type.Optional(Type.Number({ description: "Number of recent output lines to return (default: 40)" })),
	timeoutSec: Type.Optional(Type.Number({ description: "Max seconds to wait in action='wait' (default: 60)" })),
});

interface BgTaskToolDetails {
	action: string;
	task?: BackgroundTaskSnapshot;
	tasks?: BackgroundTaskSnapshot[];
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.floor((ms % 60_000) / 1000);
	return `${mins}m ${secs}s`;
}

export class BackgroundTaskManager {
	private readonly tasks = new Map<string, ManagedBackgroundTask>();
	private readonly logDir: string;
	private seq = 0;
	private readonly onTaskComplete?: (snapshot: BackgroundTaskSnapshot) => void;

	constructor(options: { logDir?: string; onTaskComplete?: (snapshot: BackgroundTaskSnapshot) => void } = {}) {
		this.logDir = options.logDir ?? join(tmpdir(), "pi-bg-tasks");
		this.onTaskComplete = options.onTaskComplete;
		mkdirSync(this.logDir, { recursive: true });
	}

	/** Launch a detached shell command and begin buffering its combined stdout/stderr. */
	start(input: {
		command: string;
		cwd: string;
		label?: string;
		isDaemon?: boolean;
		notifyOnExit?: boolean;
	}): BackgroundTaskSnapshot {
		const command = input.command.trim();
		if (!command) {
			throw new Error("bg_task(action='start') requires a non-empty command.");
		}
		const taskId = `bg-${++this.seq}`;
		const cwd = resolve(input.cwd);
		const isDaemon = Boolean(input.isDaemon);
		const notifyOnExit = input.notifyOnExit ?? !isDaemon;
		const label = input.label?.trim() || command.split("\n")[0].slice(0, 48);
		const logPath = join(this.logDir, `${taskId}-${Date.now()}.log`);

		const shellConfig = getShellConfig();
		const env: NodeJS.ProcessEnv = { ...getShellEnv() };
		const args = [...shellConfig.args];
		if (shellConfig.commandTransport === "env") {
			env[SHELL_COMMAND_ENV_VAR] = command;
		} else if (shellConfig.commandTransport !== "stdin") {
			args.push(command);
		}

		const child = spawn(shellConfig.shell, args, {
			cwd,
			env,
			detached: process.platform !== "win32",
			stdio: [shellConfig.commandTransport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		if (shellConfig.commandTransport === "stdin" && child.stdin) {
			child.stdin.end(command);
		}
		if (child.pid !== undefined) {
			trackDetachedChildPid(child.pid);
		}

		const logStream = createWriteStream(logPath, { flags: "a", encoding: "utf-8" });
		logStream.on("error", () => {});
		const task: ManagedBackgroundTask = {
			taskId,
			label,
			command,
			cwd,
			child,
			pid: child.pid,
			isDaemon,
			notifyOnExit,
			status: "running",
			exitCode: null,
			signal: null,
			startedAt: Date.now(),
			logPath,
			logStream,
			chunks: [],
			bufferBytes: 0,
			lineCount: 0,
			settledResolvers: [],
		};
		this.tasks.set(taskId, task);

		const appendData = (chunk: Buffer) => {
			const clean = sanitizeBinaryOutput(chunk.toString("utf-8")).replace(/\r\n/g, "\n");
			if (!clean) return;
			logStream.write(clean);
			task.chunks.push(clean);
			task.bufferBytes += Buffer.byteLength(clean, "utf-8");
			for (let i = 0; i < clean.length; i++) {
				if (clean.charCodeAt(i) === 10) task.lineCount++;
			}
			while (task.bufferBytes > MAX_BUFFER_BYTES && task.chunks.length > 1) {
				const dropped = task.chunks.shift();
				if (dropped) task.bufferBytes -= Buffer.byteLength(dropped, "utf-8");
			}
		};

		child.stdout?.on("data", appendData);
		child.stderr?.on("data", appendData);

		const settle = (status: BackgroundTaskStatus, code: number | null, signal: NodeJS.Signals | null) => {
			if (task.status !== "running") return;
			task.status = status;
			task.exitCode = code;
			task.signal = signal;
			task.finishedAt = Date.now();
			if (task.pid !== undefined) {
				untrackDetachedChildPid(task.pid);
			}
			task.logStream?.end();
			task.logStream = undefined;

			const snap = this.buildSnapshot(task, DEFAULT_TAIL_LINES);
			const resolvers = task.settledResolvers.splice(0);
			for (const resolveWait of resolvers) {
				resolveWait(snap);
			}
			if (task.notifyOnExit && status !== "killed") {
				this.onTaskComplete?.(snap);
			}
		};

		child.once("exit", (code, signal) => {
			const finalStatus: BackgroundTaskStatus = task.status === "killed" ? "killed" : "exited";
			settle(finalStatus, code, signal);
		});

		child.once("error", (err) => {
			appendData(Buffer.from(`\n[spawn error] ${err.message}\n`, "utf-8"));
			settle("failed", 1, null);
		});

		return this.buildSnapshot(task, DEFAULT_TAIL_LINES);
	}

	/** Return snapshot for one task. */
	status(taskId: string, tailLines = DEFAULT_TAIL_LINES): BackgroundTaskSnapshot {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`Unknown background task "${taskId}".`);
		}
		return this.buildSnapshot(task, tailLines);
	}

	/** Return snapshots for all tasks created in this session. */
	list(tailLines = 5): BackgroundTaskSnapshot[] {
		return Array.from(this.tasks.values()).map((task) => this.buildSnapshot(task, tailLines));
	}

	/** Wait for a background task to exit or until timeout/abort. */
	async wait(
		taskId: string,
		options: { timeoutMs?: number; signal?: AbortSignal; tailLines?: number } = {},
	): Promise<{
		timedOut: boolean;
		snapshot: BackgroundTaskSnapshot;
	}> {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`Unknown background task "${taskId}".`);
		}
		const tailLines = options.tailLines ?? DEFAULT_TAIL_LINES;
		if (task.status !== "running") {
			return { timedOut: false, snapshot: this.buildSnapshot(task, tailLines) };
		}

		const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_SEC * 1000;
		return new Promise((resolvePromise) => {
			let done = false;
			const finish = (timedOut: boolean) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				resolvePromise({ timedOut, snapshot: this.buildSnapshot(task, tailLines) });
			};
			const onAbort = () => finish(true);
			const timer = setTimeout(() => finish(true), timeoutMs);
			timer.unref();
			options.signal?.addEventListener("abort", onAbort, { once: true });
			task.settledResolvers.push(() => finish(false));
		});
	}

	/** Terminate a running background task's process tree. */
	stop(taskId: string): BackgroundTaskSnapshot {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`Unknown background task "${taskId}".`);
		}
		if (task.status === "running") {
			task.status = "killed";
			task.finishedAt = Date.now();
			if (task.pid !== undefined) {
				killProcessTree(task.pid);
				untrackDetachedChildPid(task.pid);
			}
			task.logStream?.end();
			task.logStream = undefined;
			const snap = this.buildSnapshot(task, DEFAULT_TAIL_LINES);
			const resolvers = task.settledResolvers.splice(0);
			for (const resolveWait of resolvers) {
				resolveWait(snap);
			}
			return snap;
		}
		return this.buildSnapshot(task, DEFAULT_TAIL_LINES);
	}

	/** Stop all still-running tasks on session shutdown. */
	stopAll(): void {
		for (const task of this.tasks.values()) {
			if (task.status === "running") {
				this.stop(task.taskId);
			}
		}
	}

	private buildSnapshot(task: ManagedBackgroundTask, tailLines: number): BackgroundTaskSnapshot {
		const combined = task.chunks.join("");
		const allLines = combined ? combined.split("\n") : [];
		const clampedCount = Math.max(1, Math.min(MAX_BUFFER_LINES, tailLines));
		const tail = allLines.slice(-clampedCount).join("\n").trimEnd();
		const now = task.finishedAt ?? Date.now();
		return {
			taskId: task.taskId,
			label: task.label,
			command: task.command,
			cwd: task.cwd,
			pid: task.pid,
			isDaemon: task.isDaemon,
			notifyOnExit: task.notifyOnExit,
			status: task.status,
			exitCode: task.exitCode,
			signal: task.signal,
			startedAt: task.startedAt,
			finishedAt: task.finishedAt,
			elapsedMs: Math.max(0, now - task.startedAt),
			logPath: task.logPath,
			lineCount: task.lineCount,
			tail,
		};
	}
}

function formatTaskSummaryLine(task: BackgroundTaskSnapshot): string {
	const state =
		task.status === "running"
			? `running (${formatDuration(task.elapsedMs)})`
			: task.status === "exited"
				? `exit ${task.exitCode ?? 0} (${formatDuration(task.elapsedMs)})`
				: `${task.status} (${formatDuration(task.elapsedMs)})`;
	const kind = task.isDaemon ? "daemon" : "task";
	return `[${task.taskId}] ${task.label} (${kind}) — ${state} | pid=${task.pid ?? "?"} | log=${task.logPath}`;
}

export default function bgTasksExtension(pi: ExtensionAPI): void {
	const depth = Number(process.env.PI_WORKER_DEPTH ?? "0");
	if (Number.isFinite(depth) && depth >= MAX_RECURSION_DEPTH) {
		return;
	}

	const manager = new BackgroundTaskManager({
		onTaskComplete: (snap) => {
			const header = `Background task ${snap.taskId} (${snap.label}) finished with exit=${snap.exitCode ?? "null"} in ${formatDuration(snap.elapsedMs)}.`;
			const body = snap.tail ? `${header}\n\nRecent output:\n${snap.tail}` : header;
			pi.sendMessage(
				{
					customType: "bg-task-complete",
					content: body,
					display: true,
					details: snap,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		},
	});

	const bgTaskTool: ToolDefinition<typeof BgTaskParams, BgTaskToolDetails> = {
		name: "bg_task",
		label: "Background Task",
		description:
			"Start and manage detached background shell commands (builds, long test suites, watchers, dev servers) without blocking the turn. Non-daemon tasks automatically notify you when finished.",
		promptSnippet:
			"Run long builds, test suites, watchers, or dev servers in the background so you can keep working in parallel (auto-notifies on exit).",
		promptGuidelines: [...BG_TASK_TOP_RULES],
		parameters: BgTaskParams,
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			switch (params.action) {
				case "start": {
					if (!params.command) {
						throw new Error("bg_task(action='start') requires `command`.");
					}
					const snap = manager.start({
						command: params.command,
						cwd: params.cwd ?? ctx.cwd,
						label: params.label,
						isDaemon: params.isDaemon,
						notifyOnExit: params.notifyOnExit,
					});
					const note = snap.notifyOnExit
						? "You will be notified automatically when it exits; continue other work now."
						: "Running as daemon; inspect logs with action='status' or terminate with action='stop'.";
					return {
						content: [{ type: "text", text: `Started ${formatTaskSummaryLine(snap)}\n${note}` }],
						details: { action: "start", task: snap },
					};
				}
				case "status": {
					if (!params.taskId) {
						throw new Error("bg_task(action='status') requires `taskId`.");
					}
					const snap = manager.status(params.taskId, params.tailLines ?? DEFAULT_TAIL_LINES);
					const text = snap.tail
						? `${formatTaskSummaryLine(snap)}\n\nOutput tail:\n${snap.tail}`
						: `${formatTaskSummaryLine(snap)}\n(no output yet)`;
					return {
						content: [{ type: "text", text }],
						details: { action: "status", task: snap },
					};
				}
				case "list": {
					const tasks = manager.list(5);
					const text =
						tasks.length === 0
							? "No background tasks in this session."
							: tasks.map(formatTaskSummaryLine).join("\n");
					return {
						content: [{ type: "text", text }],
						details: { action: "list", tasks },
					};
				}
				case "wait": {
					if (!params.taskId) {
						throw new Error("bg_task(action='wait') requires `taskId`.");
					}
					const timeoutMs = (params.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC) * 1000;
					const { timedOut, snapshot } = await manager.wait(params.taskId, {
						timeoutMs,
						signal,
						tailLines: params.tailLines ?? DEFAULT_TAIL_LINES,
					});
					const prefix = timedOut ? `Still running after ${params.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC}s: ` : "";
					const text = snapshot.tail
						? `${prefix}${formatTaskSummaryLine(snapshot)}\n\nOutput tail:\n${snapshot.tail}`
						: `${prefix}${formatTaskSummaryLine(snapshot)}`;
					return {
						content: [{ type: "text", text }],
						details: { action: "wait", task: snapshot },
					};
				}
				case "stop": {
					if (!params.taskId) {
						throw new Error("bg_task(action='stop') requires `taskId`.");
					}
					const snap = manager.stop(params.taskId);
					return {
						content: [{ type: "text", text: `Stopped ${formatTaskSummaryLine(snap)}` }],
						details: { action: "stop", task: snap },
					};
				}
			}
		},
		renderCall(args, theme, context) {
			const chevron = theme.fg("muted", context.expanded ? "▾ " : "▸ ");
			const action = args.action;
			const target = args.label ?? args.taskId ?? (args.command ? args.command.slice(0, 60) : "");
			const suffix = target ? ` ${theme.fg("accent", target)}` : "";
			return new Text(`${chevron}${theme.fg("toolTitle", theme.bold(`bg_task ${action}`))}${suffix}`, 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details;
			const task = details?.task;
			const tasks = details?.tasks;
			const container = new Container();
			if (task) {
				const badge =
					task.status === "running"
						? theme.fg("warning", "running")
						: task.status === "exited" && task.exitCode === 0
							? theme.fg("success", `exit 0`)
							: theme.fg("error", `${task.status}${task.exitCode !== null ? ` (${task.exitCode})` : ""}`);
				const summary = `  ${theme.fg("muted", task.taskId)} · ${badge} · ${theme.fg("dim", formatDuration(task.elapsedMs))}`;
				const hint =
					!expanded && !context.isError && task.tail
						? ` ${theme.fg("dim", "(")}${keyHint("app.tools.expand", "to expand")}${theme.fg("dim", ")")}`
						: "";
				container.addChild(new Text(`${summary}${hint}`, 0, 0));
				if ((expanded || context.isError) && task.tail) {
					container.addChild(new Text(`\n${theme.fg("toolOutput", task.tail)}`, 0, 0));
				}
				return container;
			}
			if (tasks) {
				if (tasks.length === 0) {
					container.addChild(new Text(`  ${theme.fg("muted", "none")}`, 0, 0));
					return container;
				}
				const running = tasks.filter((t) => t.status === "running").length;
				container.addChild(new Text(`  ${theme.fg("muted", `${tasks.length} tasks (${running} running)`)}`, 0, 0));
				if (expanded) {
					for (const item of tasks) {
						container.addChild(new Text(`  ${theme.fg("toolOutput", formatTaskSummaryLine(item))}`, 0, 0));
					}
				}
				return container;
			}
			const fallback = result.content.find((c) => c.type === "text");
			return new Text(fallback && fallback.type === "text" ? theme.fg("toolOutput", fallback.text) : "", 0, 0);
		},
	};

	pi.registerTool(bgTaskTool);

	pi.registerCommand("bg", {
		description: "List or stop background shell tasks (/bg [stop <taskId>|stop-all])",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "stop-all") {
				manager.stopAll();
				ctx.ui.notify("Stopped all background tasks.", "info");
				return;
			}
			if (parts[0] === "stop" && parts[1]) {
				const snap = manager.stop(parts[1]);
				ctx.ui.notify(`Stopped ${snap.taskId} (${snap.label}).`, "info");
				return;
			}
			const tasks = manager.list(3);
			if (tasks.length === 0) {
				ctx.ui.notify("No background tasks in this session.", "info");
				return;
			}
			ctx.ui.notify(tasks.map(formatTaskSummaryLine).join("\n"), "info");
		},
	});

	pi.on("before_agent_start", (event) => {
		for (const rule of BG_TASK_TOP_RULES) {
			if (!event.systemPromptOptions.promptGuidelines.includes(rule)) {
				event.systemPromptOptions.promptGuidelines.push(rule);
			}
		}
	});

	pi.on("session_shutdown", () => {
		manager.stopAll();
	});
}
