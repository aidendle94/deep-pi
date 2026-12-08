/**
 * Isolated OS-process Pi RPC worker client.
 *
 * Launches `rpc-entry.js --mode rpc` inside the selected isolation boundary (`seatbelt` | `docker` | `process`),
 * enforces strict LF-delimited JSONL framing, streams session events, tracks DeepSeek V4.1 usage/cache metrics,
 * supports live `steer` / `followUp` / `abort`, and tears down the entire process group cleanly.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { JsonAgentSessionEvent } from "../../modes/json-event.ts";
import { attachJsonlLineReader, serializeJsonLine } from "../../modes/rpc/jsonl.ts";
import type { RpcResponse } from "../../modes/rpc/rpc-types.ts";
import { checkWorkerBudget } from "./budget.ts";
import { buildIsolationLaunchCommand } from "./isolation.ts";
import {
	createEmptyUsageMetrics,
	type WorkerLaunchSpec,
	type WorkerRunResult,
	type WorkerStatus,
	type WorkerStreamEvent,
	type WorkerUsageMetrics,
} from "./types.ts";

type EventListener = (event: WorkerStreamEvent) => void;

interface PendingRpcRequest {
	resolve: (response: RpcResponse) => void;
	reject: (error: Error) => void;
}

/**
 * Assemble the KV-cache-friendly worker prompt file:
 * Shared static prefix FIRST (identical bytes across workers for DeepSeek V4.1 APC reuse),
 * followed by worker-specific role instructions.
 */
function buildWorkerSystemPromptText(spec: WorkerLaunchSpec): string {
	const parts: string[] = [];
	if (spec.sharedPrefix?.trim()) {
		parts.push(spec.sharedPrefix.trim());
	}
	if (spec.systemPrompt.trim()) {
		parts.push(spec.systemPrompt.trim());
	}
	return parts.join("\n\n---\n\n");
}

function isRpcResponseRecord(value: unknown): value is RpcResponse {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === "response" &&
		typeof (value as { command?: unknown }).command === "string"
	);
}

export class IsolatedRpcWorker {
	readonly spec: WorkerLaunchSpec;
	private child: ChildProcess | null = null;
	private stopStdoutReader: (() => void) | null = null;
	private readonly listeners = new Set<EventListener>();
	private readonly pending = new Map<string, PendingRpcRequest>();
	private reqSeq = 0;
	private statusValue: WorkerStatus = "queued";
	private startedAt = 0;
	private stderrText = "";
	private lastAssistantText = "";
	private currentAssistantText = "";
	private usage: WorkerUsageMetrics = createEmptyUsageMetrics();
	private readonly toolCalls: Array<{ name: string; args: Record<string, unknown>; isError: boolean }> = [];
	private readonly pendingToolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
	private settleResolvers: Array<(outcome: { ok: boolean; error?: string }) => void> = [];
	private budgetAbortReason: string | undefined;
	private wrapUpNudged = false;
	private timeoutHandle: ReturnType<typeof setTimeout> | undefined;
	private tempFiles: string[] = [];
	private disposed = false;

	constructor(spec: WorkerLaunchSpec) {
		this.spec = spec;
	}

	get status(): WorkerStatus {
		return this.statusValue;
	}

	get metrics(): WorkerUsageMetrics {
		return {
			...this.usage,
			elapsedMs: this.startedAt > 0 ? Date.now() - this.startedAt : this.usage.elapsedMs,
		};
	}

	get lastOutput(): string {
		return this.lastAssistantText || this.currentAssistantText;
	}

	get stderr(): string {
		return this.stderrText;
	}

	get recordedToolCalls(): ReadonlyArray<{ name: string; args: Record<string, unknown>; isError: boolean }> {
		return this.toolCalls;
	}

	subscribe(listener: EventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: WorkerStreamEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// Listener errors never crash worker lifecycle.
			}
		}
	}

	private setStatus(next: WorkerStatus, detail?: string): void {
		this.statusValue = next;
		this.emit({ kind: "status", workerId: this.spec.workerId, status: next, detail });
	}

	/** Spawn the isolated Pi RPC child process and verify it responds to `get_state`. */
	async start(): Promise<void> {
		if (this.child) throw new Error(`Worker ${this.spec.workerId} already started`);
		if (this.disposed) throw new Error(`Worker ${this.spec.workerId} is disposed`);

		mkdirSync(this.spec.sessionDir, { recursive: true });
		const workerAgentDir = join(this.spec.sessionDir, "agent");
		mkdirSync(workerAgentDir, { recursive: true });
		this.setStatus("starting");
		this.startedAt = Date.now();

		const promptText = buildWorkerSystemPromptText(this.spec);
		const promptPath = join(this.spec.sessionDir, "system-prompt.md");
		writeFileSync(promptPath, promptText, { encoding: "utf-8", mode: 0o600 });
		this.tempFiles.push(promptPath);

		const rpcArgs: string[] = [
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"-e",
			"builtin:deepseek-local",
			"--provider",
			this.spec.provider,
			"--model",
			this.spec.modelId,
			"--thinking",
			this.spec.thinkingLevel,
			"--session-dir",
			this.spec.sessionDir,
			"--append-system-prompt",
			promptPath,
		];

		if (this.spec.swarmSocketPath && this.spec.swarmWorkerToken) {
			rpcArgs.push("-e", "builtin:swarm-worker");
		}

		const allowedTools = [...this.spec.tools];
		if (this.spec.swarmSocketPath && this.spec.swarmWorkerToken) {
			for (const swarmTool of [
				"board_publish",
				"board_search",
				"board_visit",
				"state_read",
				"state_propose",
				"report_done",
			]) {
				if (!allowedTools.includes(swarmTool)) {
					allowedTools.push(swarmTool);
				}
			}
		}
		if (allowedTools.length > 0) {
			rpcArgs.push("--tools", allowedTools.join(","));
		}

		const workerEnv: Record<string, string> = {
			PI_WORKER_DEPTH: String(this.spec.depth),
			PI_WORKER_ID: this.spec.workerId,
			PI_WORKER_WORKSPACE_MODE: this.spec.workspaceMode,
			// Isolate worker Pi metadata/locks (trust.json.lock, model caches) from the host's ~/.pi/agent.
			PI_CODING_AGENT_DIR: workerAgentDir,
			...(this.spec.passthroughEnv ?? {}),
		};
		if (this.spec.swarmSocketPath && this.spec.swarmWorkerToken) {
			workerEnv.PI_SWARM_SOCKET = this.spec.swarmSocketPath;
			workerEnv.PI_SWARM_TOKEN = this.spec.swarmWorkerToken;
			if (this.spec.swarmAlias) {
				workerEnv.PI_SWARM_ALIAS = this.spec.swarmAlias;
			}
		}

		const seatbeltProfilePath = join(this.spec.sessionDir, "worker.sb");
		const launch = buildIsolationLaunchCommand({
			tier: this.spec.isolation,
			cwd: this.spec.cwd,
			sessionDir: this.spec.sessionDir,
			readOnly: this.spec.readOnly,
			networkPolicy: this.spec.networkPolicy,
			rpcArgs,
			workerEnv,
			unixSocketPath: this.spec.swarmSocketPath,
			inferenceServerUrl: this.spec.inferenceServerUrl,
			dockerImage: this.spec.dockerImage,
			seatbeltProfilePath,
		});

		if (launch.seatbeltProfile) {
			writeFileSync(seatbeltProfilePath, launch.seatbeltProfile, { encoding: "utf-8", mode: 0o600 });
			this.tempFiles.push(seatbeltProfilePath);
		}

		const child = spawn(launch.command, launch.args, {
			cwd: launch.cwd,
			env: launch.env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		this.child = child;

		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf-8");
			this.stderrText += text;
			if (this.stderrText.length > 32_768) {
				this.stderrText = this.stderrText.slice(-32_768);
			}
			this.emit({ kind: "stderr", workerId: this.spec.workerId, text });
		});

		child.once("exit", (code, signal) => {
			this.clearTimer();
			const reason = this.budgetAbortReason ?? `Worker exited (code=${code ?? "null"}, signal=${signal ?? "none"})`;
			const err = new Error(this.stderrText ? `${reason}\n${this.stderrText.trim()}` : reason);
			for (const [, req] of this.pending) {
				req.reject(err);
			}
			this.pending.clear();
			if (this.statusValue === "running" || this.statusValue === "starting") {
				this.setStatus(this.budgetAbortReason ? "aborted" : "failed", reason);
			}
			this.resolveSettle({ ok: false, error: err.message });
		});

		child.once("error", (error) => {
			this.clearTimer();
			for (const [, req] of this.pending) {
				req.reject(error);
			}
			this.pending.clear();
			this.setStatus("failed", error.message);
			this.resolveSettle({ ok: false, error: error.message });
		});

		if (!child.stdout || !child.stdin) {
			throw new Error("Failed to open stdio pipes for worker process");
		}

		this.stopStdoutReader = attachJsonlLineReader(child.stdout, (line) => {
			this.handleLine(line);
		});

		// Handshake via `get_state` so we know the RPC server is ready before prompting.
		await this.sendRpcCommand({ type: "get_state" }, 15_000);
		this.setStatus("idle");
	}

	/** Send a prompt and wait until `agent_settled` (or abort/budget/crash). */
	async runPrompt(
		message: string,
		options: { signal?: AbortSignal; worktreePath?: string; worktreeBranch?: string } = {},
	): Promise<WorkerRunResult> {
		if (!this.child) {
			await this.start();
		}

		const abortHandler = () => {
			void this.abort();
		};
		if (options.signal) {
			if (options.signal.aborted) {
				await this.abort();
				return this.buildResult(message, "aborted", "Aborted by parent", options);
			}
			options.signal.addEventListener("abort", abortHandler, { once: true });
		}

		this.budgetAbortReason = undefined;
		this.wrapUpNudged = false;
		this.currentAssistantText = "";
		this.setStatus("running");

		const timeoutMs = this.spec.budget?.timeoutMs;
		if (timeoutMs && timeoutMs > 0) {
			this.timeoutHandle = setTimeout(() => {
				this.budgetAbortReason = `Worker timed out after ${Math.round(timeoutMs / 1000)}s`;
				void this.abort();
			}, timeoutMs);
		}

		const settledPromise = new Promise<{ ok: boolean; error?: string }>((resolveSettle) => {
			this.settleResolvers.push(resolveSettle);
		});

		try {
			const response = await this.sendRpcCommand({ type: "prompt", message }, 30_000);
			if (!response.success) {
				const errMsg = "error" in response ? response.error : "Prompt rejected";
				this.setStatus("failed", errMsg);
				return this.buildResult(message, "failed", errMsg, options);
			}
			const data = "data" in response ? (response.data as { disposition?: string } | undefined) : undefined;
			if (data?.disposition === "handled") {
				this.setStatus("completed");
				return this.buildResult(message, "completed", undefined, options);
			}

			const outcome = await settledPromise;
			if (options.signal?.aborted || this.budgetAbortReason) {
				const reason = this.budgetAbortReason ?? "Aborted";
				this.setStatus("aborted", reason);
				return this.buildResult(message, "aborted", reason, options);
			}
			if (!outcome.ok) {
				this.setStatus("failed", outcome.error);
				return this.buildResult(message, "failed", outcome.error, options);
			}
			this.setStatus("completed");
			return this.buildResult(message, "completed", undefined, options);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const finalStatus = options.signal?.aborted || this.budgetAbortReason ? "aborted" : "failed";
			this.setStatus(finalStatus, msg);
			return this.buildResult(message, finalStatus, msg, options);
		} finally {
			this.clearTimer();
			options.signal?.removeEventListener("abort", abortHandler);
		}
	}

	/** Queue a steering message on an actively streaming worker. */
	async steer(message: string): Promise<void> {
		const res = await this.sendRpcCommand({ type: "steer", message }, 10_000);
		if (!res.success && "error" in res) {
			throw new Error(res.error);
		}
	}

	/** Queue a follow-up message on a worker. */
	async followUp(message: string): Promise<void> {
		const res = await this.sendRpcCommand({ type: "follow_up", message }, 10_000);
		if (!res.success && "error" in res) {
			throw new Error(res.error);
		}
	}

	/** Request active-turn abort inside the worker RPC process, with guaranteed process-group fallback. */
	async abort(): Promise<void> {
		if (!this.child || this.child.exitCode !== null) return;
		try {
			await this.sendRpcCommand({ type: "abort" }, 3_000);
		} catch {
			// Fall back to killing the process group if RPC is unresponsive.
			this.killProcessGroup("SIGTERM");
			return;
		}
		// Guarantee termination if RPC acknowledged abort while an in-flight stream or subprocess hangs.
		if (this.settleResolvers.length > 0) {
			const childRef = this.child;
			const guard = setTimeout(() => {
				if (this.child === childRef && childRef.exitCode === null && this.settleResolvers.length > 0) {
					this.killChildTree(childRef, "SIGTERM");
				}
			}, 4_000);
			guard.unref();
		}
	}

	/** Orderly shutdown + guaranteed process-group teardown + temp policy cleanup. */
	async stop(): Promise<void> {
		this.disposed = true;
		this.clearTimer();
		const child = this.child;
		this.child = null;

		this.stopStdoutReader?.();
		this.stopStdoutReader = null;

		if (child && child.exitCode === null) {
			try {
				child.stdin?.end();
			} catch {
				// Ignore already closed stdin.
			}
			this.killChildTree(child, "SIGTERM");
			await new Promise<void>((resolveExit) => {
				const forceTimer = setTimeout(() => {
					this.killChildTree(child, "SIGKILL");
					resolveExit();
				}, 2_000);
				child.once("exit", () => {
					clearTimeout(forceTimer);
					resolveExit();
				});
			});
		}

		for (const file of this.tempFiles.splice(0)) {
			try {
				rmSync(file, { force: true });
			} catch {
				// Best-effort cleanup.
			}
		}
	}

	private killProcessGroup(signal: NodeJS.Signals): void {
		if (!this.child) return;
		this.killChildTree(this.child, signal);
	}

	private killChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
		if (child.pid && process.platform !== "win32") {
			try {
				process.kill(-child.pid, signal);
				return;
			} catch {
				// Fall back to direct child kill.
			}
		}
		try {
			child.kill(signal);
		} catch {
			// Already exited.
		}
	}

	private clearTimer(): void {
		if (this.timeoutHandle) {
			clearTimeout(this.timeoutHandle);
			this.timeoutHandle = undefined;
		}
	}

	private resolveSettle(outcome: { ok: boolean; error?: string }): void {
		const resolvers = this.settleResolvers.splice(0);
		for (const resolve of resolvers) {
			resolve(outcome);
		}
	}

	private buildResult(
		task: string,
		status: "completed" | "failed" | "aborted",
		error: string | undefined,
		options: { worktreePath?: string; worktreeBranch?: string },
	): WorkerRunResult {
		const finalMetrics = this.metrics;
		return {
			workerId: this.spec.workerId,
			profileName: this.spec.profileName,
			task,
			status,
			output: this.lastOutput.trim(),
			error,
			stderr: this.stderrText.trim(),
			provider: this.spec.provider,
			modelId: this.spec.modelId,
			thinkingLevel: this.spec.thinkingLevel,
			isolation: this.spec.isolation,
			workspaceMode: this.spec.workspaceMode,
			worktreePath: options.worktreePath,
			worktreeBranch: options.worktreeBranch,
			sessionFile: resolve(this.spec.sessionDir),
			usage: finalMetrics,
			toolCalls: [...this.toolCalls],
		};
	}

	private sendRpcCommand(body: Record<string, unknown>, timeoutMs: number): Promise<RpcResponse> {
		const child = this.child;
		if (!child || !child.stdin || child.exitCode !== null) {
			return Promise.reject(new Error(`Worker ${this.spec.workerId} process is not running`));
		}
		const id = `wreq-${++this.reqSeq}`;
		const payload = serializeJsonLine({ id, ...body });

		return new Promise<RpcResponse>((resolveReq, rejectReq) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				rejectReq(new Error(`RPC command ${String(body.type)} timed out after ${timeoutMs}ms`));
			}, timeoutMs);

			this.pending.set(id, {
				resolve: (res) => {
					clearTimeout(timer);
					resolveReq(res);
				},
				reject: (err) => {
					clearTimeout(timer);
					rejectReq(err);
				},
			});

			child.stdin?.write(payload, (err) => {
				if (err) {
					clearTimeout(timer);
					this.pending.delete(id);
					rejectReq(err);
				}
			});
		});
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return;
		}

		if (isRpcResponseRecord(parsed)) {
			const id = parsed.id;
			if (id) {
				const pending = this.pending.get(id);
				if (pending) {
					this.pending.delete(id);
					pending.resolve(parsed);
				}
			}
			return;
		}

		if (typeof parsed !== "object" || parsed === null || typeof (parsed as { type?: unknown }).type !== "string") {
			return;
		}

		const event = parsed as JsonAgentSessionEvent;
		this.handleSessionEvent(event);
	}

	private handleSessionEvent(event: JsonAgentSessionEvent): void {
		if (event.type === "message_update") {
			const update = event.assistantMessageEvent;
			if (update.type === "text_delta") {
				this.currentAssistantText += update.delta;
				this.emit({ kind: "text_delta", workerId: this.spec.workerId, delta: update.delta });
			} else if (update.type === "thinking_delta") {
				this.emit({ kind: "thinking_delta", workerId: this.spec.workerId, delta: update.delta });
			}
			return;
		}

		if (event.type === "tool_execution_start") {
			const args = (typeof event.args === "object" && event.args !== null ? event.args : {}) as Record<
				string,
				unknown
			>;
			this.pendingToolCalls.set(event.toolCallId, { name: event.toolName, args });
			this.emit({ kind: "tool_start", workerId: this.spec.workerId, toolName: event.toolName, args });
			return;
		}

		if (event.type === "tool_execution_end") {
			const pendingCall = this.pendingToolCalls.get(event.toolCallId);
			this.pendingToolCalls.delete(event.toolCallId);
			this.toolCalls.push({
				name: event.toolName,
				args: pendingCall?.args ?? {},
				isError: event.isError,
			});
			this.emit({
				kind: "tool_end",
				workerId: this.spec.workerId,
				toolName: event.toolName,
				isError: event.isError,
			});
			return;
		}

		if (event.type === "message_end" && event.message.role === "assistant") {
			const msg = event.message;
			const textParts: string[] = [];
			for (const block of msg.content) {
				if (block.type === "text") textParts.push(block.text);
			}
			if (textParts.length > 0) {
				this.lastAssistantText = textParts.join("\n");
				this.currentAssistantText = "";
			}

			this.usage.turns += 1;
			if (msg.usage) {
				this.usage.input += msg.usage.input ?? 0;
				this.usage.output += msg.usage.output ?? 0;
				this.usage.cacheRead += msg.usage.cacheRead ?? 0;
				this.usage.cacheWrite += msg.usage.cacheWrite ?? 0;
				this.usage.totalTokens +=
					msg.usage.totalTokens ??
					(msg.usage.input ?? 0) +
						(msg.usage.output ?? 0) +
						(msg.usage.cacheRead ?? 0) +
						(msg.usage.cacheWrite ?? 0);
				this.usage.cost += msg.usage.cost?.total ?? 0;
				this.usage.contextTokens =
					(msg.usage.input ?? 0) +
					(msg.usage.cacheRead ?? 0) +
					(msg.usage.cacheWrite ?? 0) +
					(msg.usage.output ?? 0);
			}
			this.usage.elapsedMs = this.startedAt > 0 ? Date.now() - this.startedAt : 0;
			this.emit({ kind: "usage", workerId: this.spec.workerId, usage: this.metrics });

			// Enforce local GB10 budget circuit breakers immediately after each assistant turn.
			const check = checkWorkerBudget(this.metrics, this.spec.budget);
			if (check.kind === "exceeded") {
				this.budgetAbortReason = check.reason;
				void this.abort();
			} else if (
				!this.wrapUpNudged &&
				this.spec.budget?.maxTurns &&
				this.spec.budget.maxTurns >= 3 &&
				this.usage.turns === this.spec.budget.maxTurns - 1
			) {
				// Nudge worker on its penultimate turn so it emits a clean final summary instead of aborting mid-loop.
				this.wrapUpNudged = true;
				void this.steer(
					"Final turn approaching: stop calling tools and output your concise, complete final summary now.",
				).catch(() => {});
			}
			return;
		}

		if (event.type === "agent_settled") {
			this.resolveSettle({ ok: true });
		}
	}
}
