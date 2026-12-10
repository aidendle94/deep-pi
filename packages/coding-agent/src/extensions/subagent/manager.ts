/**
 * Layer 1/2 shared SubagentManager:
 * - Owns the GB10 `InferenceSlotScheduler` (shared with Layer 3 `builtin:swarm`)
 * - Executes isolated foreground workers (`single`, `parallel`, `chain`)
 * - Manages persistent background workers (`spawn`, `message`, `wait`, `stop`, `list`) with reactive parent wakeups
 * - Tracks worktrees, rolls usage into `pi.appendUsage()`, and cleans up cleanly on `session_shutdown`
 */

import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { EventBus } from "../../core/event-bus.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import {
	DEEPSEEK_LOCAL_PROVIDER_ID,
	DEFAULT_DEEPSEEK_MODEL_ID,
	resolveDeepSeekServerUrl,
} from "../deepseek-local/client.ts";
import { DEFAULT_SOFT_CONTEXT_CAP, formatWorkerMetrics, recordWorkerUsageToParent } from "./budget.ts";
import { resolveDefaultIsolationTier } from "./isolation.ts";
import { discoverAgentProfiles } from "./profiles.ts";
import { IsolatedRpcWorker } from "./rpc-worker.ts";
import { InferenceSlotScheduler } from "./scheduler.ts";
import type {
	AgentProfile,
	IsolationTier,
	NetworkPolicy,
	WorkerBudgetConfig,
	WorkerLaunchSpec,
	WorkerRunResult,
	WorkerStatus,
	WorkerStreamEvent,
	WorkerUsageMetrics,
	WorkspaceMode,
} from "./types.ts";
import {
	cleanupWorkerWorktree,
	diffWorkerWorktree,
	mergeWorkerWorktree,
	type PreparedWorkspace,
	prepareWorkerWorkspace,
	type WorktreeDiffSummary,
	type WorktreeMergeResult,
} from "./workspace.ts";

export interface ManagedWorkerRecord {
	readonly workerId: string;
	readonly profileName: string;
	readonly task: string;
	readonly background: boolean;
	readonly isolation: IsolationTier;
	readonly workspace: PreparedWorkspace;
	readonly provider: string;
	readonly modelId: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly worker: IsolatedRpcWorker;
	status: WorkerStatus;
	lastTool?: string;
	lastResult?: WorkerRunResult;
	pendingPromise?: Promise<WorkerRunResult>;
	readonly createdAt: number;
}

export interface RunWorkerRequest {
	agent: string;
	task: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	isolation?: IsolationTier;
	workspaceMode?: WorkspaceMode;
	networkPolicy?: NetworkPolicy;
	sharedPrefix?: string;
	swarmSocketPath?: string;
	swarmWorkerToken?: string;
	swarmAlias?: string;
	budget?: WorkerBudgetConfig;
	includeProjectAgents?: boolean;
	toolsOverride?: string[];
	systemPromptAppend?: string;
	usageKind?: "subagent" | "swarm";
	onEvent?: (event: WorkerStreamEvent) => void;
}

type ManagerChangeListener = () => void;

const managerByEventBus = new WeakMap<EventBus, SubagentManager>();

export function getSharedSubagentManager(pi: ExtensionAPI): SubagentManager {
	// Key on the session-scoped `pi.events` bus so `builtin:subagent` and `builtin:swarm`
	// share one worker registry and one GB10 InferenceSlotScheduler per Pi session.
	let manager = managerByEventBus.get(pi.events);
	if (!manager) {
		manager = new SubagentManager(pi);
		managerByEventBus.set(pi.events, manager);
	}
	return manager;
}

function makeWorkerId(profileName: string): string {
	const suffix = randomBytes(3).toString("hex");
	const clean = profileName.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 16) || "worker";
	return `${clean}-${suffix}`;
}

/**
 * Pick a worker's provider and model: explicit override > profile > DeepSeek V4.1 local default.
 * The parent's provider is never inherited: a worker runs with its own agent dir, so it does not see
 * the parent's `models.json` providers or credentials. The parent's model is reused only when it is
 * on the provider the worker ends up with.
 */
export function resolveWorkerModel(
	request: Pick<RunWorkerRequest, "provider" | "model">,
	profile: Pick<AgentProfile, "provider" | "model">,
	parentModel: { provider: string; id: string } | undefined,
): { provider: string; modelId: string } {
	const provider = request.provider ?? profile.provider ?? DEEPSEEK_LOCAL_PROVIDER_ID;
	const modelId =
		request.model ??
		profile.model ??
		(parentModel?.provider === provider ? parentModel.id : DEFAULT_DEEPSEEK_MODEL_ID);
	return { provider, modelId };
}

export class SubagentManager {
	readonly pi: ExtensionAPI;
	readonly scheduler: InferenceSlotScheduler;
	private readonly workers = new Map<string, ManagedWorkerRecord>();
	private readonly changeListeners = new Set<ManagerChangeListener>();
	private readonly runtimeRootDir: string;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
		const envConc = process.env.PI_MAX_CONCURRENT_WORKERS ? Number(process.env.PI_MAX_CONCURRENT_WORKERS) : undefined;
		this.scheduler = new InferenceSlotScheduler({
			maxConcurrent: envConc,
			inferenceServerUrl: resolveDeepSeekServerUrl(),
		});
		this.runtimeRootDir = join(tmpdir(), `pi-workers-${process.pid}`);
		mkdirSync(this.runtimeRootDir, { recursive: true });
	}

	onChange(listener: ManagerChangeListener): () => void {
		this.changeListeners.add(listener);
		return () => {
			this.changeListeners.delete(listener);
		};
	}

	private notifyChange(): void {
		for (const listener of this.changeListeners) {
			try {
				listener();
			} catch {
				// Ignore UI listener errors.
			}
		}
	}

	listWorkers(): ManagedWorkerRecord[] {
		return Array.from(this.workers.values());
	}

	getWorker(workerId: string): ManagedWorkerRecord | undefined {
		return this.workers.get(workerId);
	}

	/** Resolve an agent profile by name, honoring project trust boundaries. */
	resolveProfile(name: string, ctx: ExtensionContext, includeProject = false): AgentProfile | undefined {
		const trustedProject = includeProject && ctx.isProjectTrusted();
		const { profiles } = discoverAgentProfiles({ cwd: ctx.cwd, includeProject: trustedProject });
		return profiles.find((p) => p.name === name);
	}

	/** Build launch spec + prepared workspace for a worker request. */
	private async createManagedWorker(
		request: RunWorkerRequest,
		ctx: ExtensionContext,
		background: boolean,
	): Promise<ManagedWorkerRecord> {
		const profile = this.resolveProfile(request.agent, ctx, request.includeProjectAgents);
		if (!profile) {
			const available = discoverAgentProfiles({
				cwd: ctx.cwd,
				includeProject: Boolean(request.includeProjectAgents && ctx.isProjectTrusted()),
			})
				.profiles.map((p) => p.name)
				.join(", ");
			throw new Error(`Unknown agent profile "${request.agent}". Available: ${available}`);
		}

		const workerId = makeWorkerId(profile.name);
		const baseCwd = resolve(request.cwd ?? ctx.cwd);
		const workspaceMode: WorkspaceMode =
			request.workspaceMode ?? profile.workspaceMode ?? (profile.readOnly ? "inherit" : "worktree");
		const isolation: IsolationTier = request.isolation ?? resolveDefaultIsolationTier();
		const networkPolicy: NetworkPolicy = request.networkPolicy ?? profile.networkPolicy ?? "inference-only";

		const { provider, modelId } = resolveWorkerModel(request, profile, ctx.model);
		const thinkingLevel: ThinkingLevel =
			request.thinkingLevel ?? profile.thinkingLevel ?? (profile.readOnly ? "off" : "high");

		const runSegment = request.swarmAlias ?? "subagent";
		const worktreeBaseDir = join(this.runtimeRootDir, "worktrees", runSegment);
		const workspace = await prepareWorkerWorkspace({
			mode: workspaceMode,
			baseCwd,
			runId: runSegment,
			workerId,
			worktreeBaseDir,
		});

		const sessionDir = join(this.runtimeRootDir, "sessions", workerId);
		mkdirSync(sessionDir, { recursive: true });

		const currentDepth = Number(process.env.PI_WORKER_DEPTH ?? "0");
		const systemPrompt = request.systemPromptAppend
			? `${profile.systemPrompt}\n\n${request.systemPromptAppend}`
			: profile.systemPrompt;

		const spec: WorkerLaunchSpec = {
			workerId,
			profileName: profile.name,
			readOnly: profile.readOnly,
			cwd: workspace.cwd,
			sessionDir,
			provider,
			modelId,
			thinkingLevel,
			tools: request.toolsOverride ?? profile.tools,
			systemPrompt,
			sharedPrefix: request.sharedPrefix,
			isolation,
			workspaceMode: workspace.mode,
			networkPolicy,
			swarmSocketPath: request.swarmSocketPath,
			swarmWorkerToken: request.swarmWorkerToken,
			swarmAlias: request.swarmAlias,
			budget: {
				maxContextTokens: DEFAULT_SOFT_CONTEXT_CAP,
				...(profile.defaultMaxTurns ? { maxTurns: profile.defaultMaxTurns } : {}),
				...(profile.defaultTimeoutMs ? { timeoutMs: profile.defaultTimeoutMs } : {}),
				...request.budget,
			},
			depth: currentDepth + 1,
			inferenceServerUrl: resolveDeepSeekServerUrl(),
		};

		const worker = new IsolatedRpcWorker(spec);
		const record: ManagedWorkerRecord = {
			workerId,
			profileName: profile.name,
			task: request.task,
			background,
			isolation,
			workspace,
			provider,
			modelId,
			thinkingLevel,
			worker,
			status: "queued",
			createdAt: Date.now(),
		};

		worker.subscribe((event) => {
			if (event.kind === "status") {
				record.status = event.status;
			} else if (event.kind === "tool_start") {
				record.lastTool = event.toolName;
			}
			this.notifyChange();
			request.onEvent?.(event);
		});

		this.workers.set(workerId, record);
		this.notifyChange();
		return record;
	}

	/** Run a single foreground isolated subagent and dispose its process after settling (preserving worktree if changed). */
	async runSingle(request: RunWorkerRequest, ctx: ExtensionContext, signal?: AbortSignal): Promise<WorkerRunResult> {
		const record = await this.createManagedWorker(request, ctx, false);
		let lease: Awaited<ReturnType<InferenceSlotScheduler["acquire"]>> | undefined;
		try {
			// Overlap RPC process boot with APC prefix stagger / slot acquisition so the worker is warm on grant.
			lease = await this.scheduler.acquireDuring(record.worker.start(), signal);
			const result = await record.worker.runPrompt(request.task, {
				signal,
				worktreePath: record.workspace.worktreePath,
				worktreeBranch: record.workspace.branchName,
			});
			record.lastResult = result;
			record.status = result.status;
			recordWorkerUsageToParent(this.pi, {
				kind: request.usageKind ?? "subagent",
				provider: result.provider,
				model: result.modelId,
				note: `${result.profileName}:${result.workerId}`,
				metrics: result.usage,
			});
			this.notifyChange();
			return result;
		} finally {
			lease?.release();
			await record.worker.stop();
		}
	}

	/** Run multiple subagents concurrently bounded by the GB10 `InferenceSlotScheduler` with a shared APC prefix. */
	async runParallel(
		requests: RunWorkerRequest[],
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<WorkerRunResult[]> {
		const sharedParallelPrefix =
			requests.length > 1
				? [
						"# Parallel Isolated Worker Batch",
						`Repository root: ${resolve(ctx.cwd)}`,
						"Stay strictly inside your assigned file subset/scope. Return concise structured findings with exact `file:line` citations and verbatim snippets so the parent does not need to re-read files.",
					].join("\n")
				: undefined;

		return Promise.all(
			requests.map((req) =>
				this.runSingle(
					{
						...req,
						sharedPrefix: req.sharedPrefix ?? sharedParallelPrefix,
						budget: req.budget ?? (req.agent === "scout" ? { maxTurns: 10 } : undefined),
					},
					ctx,
					signal,
				),
			),
		);
	}

	/** Run subagents sequentially, substituting `{previous}` in each step's task with the prior step's output. */
	async runChain(steps: RunWorkerRequest[], ctx: ExtensionContext, signal?: AbortSignal): Promise<WorkerRunResult[]> {
		const results: WorkerRunResult[] = [];
		let previous = "";
		for (const step of steps) {
			if (signal?.aborted) break;
			const resolvedTask = step.task.replaceAll("{previous}", previous);
			const res = await this.runSingle({ ...step, task: resolvedTask }, ctx, signal);
			results.push(res);
			if (res.status !== "completed") {
				break;
			}
			previous = res.output;
		}
		return results;
	}

	/**
	 * Spawn a persistent background worker that stays alive across turns, supports `steer`/`followUp`,
	 * and wakes the parent coordinator via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`.
	 */
	async spawnBackground(
		request: RunWorkerRequest,
		ctx: ExtensionContext,
		options: { wakeParentOnSettle?: boolean; onSettled?: (result: WorkerRunResult) => void } = {},
	): Promise<ManagedWorkerRecord> {
		const record = await this.createManagedWorker(request, ctx, true);
		const wakeParent = options.wakeParentOnSettle !== false;

		const runPromise = (async (): Promise<WorkerRunResult> => {
			let lease: Awaited<ReturnType<InferenceSlotScheduler["acquire"]>> | undefined;
			try {
				lease = await this.scheduler.acquireDuring(record.worker.start());
				const result = await record.worker.runPrompt(request.task, {
					worktreePath: record.workspace.worktreePath,
					worktreeBranch: record.workspace.branchName,
				});
				record.lastResult = result;
				record.status = result.status;
				recordWorkerUsageToParent(this.pi, {
					kind: request.usageKind ?? "subagent",
					provider: result.provider,
					model: result.modelId,
					note: `${result.profileName}:${result.workerId}`,
					metrics: result.usage,
				});
				this.notifyChange();
				options.onSettled?.(result);

				if (wakeParent) {
					const metricsText = formatWorkerMetrics(result.usage, `${result.provider}/${result.modelId}`);
					const branchNote = result.worktreeBranch ? `\nWorktree branch: ${result.worktreeBranch}` : "";
					const body =
						result.status === "completed"
							? result.output || "(no output)"
							: `Error: ${result.error ?? result.stderr ?? result.status}`;
					const truncated = body.length > 6_000 ? `${body.slice(0, 6_000)}\n...[truncated]` : body;
					this.pi.sendMessage(
						{
							customType: request.usageKind === "swarm" ? "swarm-worker-settled" : "subagent-settled",
							content: `[${result.workerId} (${result.profileName}) ${result.status} | ${metricsText}]${branchNote}\n\n${truncated}`,
							display: true,
							details: {
								workerId: result.workerId,
								profileName: result.profileName,
								status: result.status,
								worktreeBranch: result.worktreeBranch,
								usage: result.usage,
							},
						},
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}

				return result;
			} finally {
				lease?.release();
			}
		})();

		record.pendingPromise = runPromise;
		return record;
	}

	/** Send a live `steer` or `followUp` message to an existing background worker. */
	async messageWorker(workerId: string, message: string, delivery: "steer" | "followUp" = "followUp"): Promise<void> {
		const record = this.workers.get(workerId);
		if (!record) {
			throw new Error(`Worker "${workerId}" not found`);
		}
		if (delivery === "steer") {
			await record.worker.steer(message);
		} else {
			await record.worker.followUp(message);
		}
	}

	/** Wait for one or more background workers to settle. */
	async waitForWorkers(workerIds: string[], signal?: AbortSignal): Promise<WorkerRunResult[]> {
		const targets = workerIds.map((id) => {
			const record = this.workers.get(id);
			if (!record) throw new Error(`Worker "${id}" not found`);
			return record;
		});

		const waitOne = async (record: ManagedWorkerRecord): Promise<WorkerRunResult> => {
			if (
				record.lastResult &&
				record.status !== "running" &&
				record.status !== "starting" &&
				record.status !== "queued"
			) {
				return record.lastResult;
			}
			if (!record.pendingPromise) {
				throw new Error(`Worker "${record.workerId}" has no active run`);
			}
			if (!signal) {
				return record.pendingPromise;
			}
			return new Promise<WorkerRunResult>((resolveWait, rejectWait) => {
				if (signal.aborted) {
					rejectWait(new Error("Wait aborted"));
					return;
				}
				const onAbort = () => rejectWait(new Error("Wait aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
				void record.pendingPromise!.then(
					(res) => {
						signal.removeEventListener("abort", onAbort);
						resolveWait(res);
					},
					(err) => {
						signal.removeEventListener("abort", onAbort);
						rejectWait(err);
					},
				);
			});
		};

		return Promise.all(targets.map(waitOne));
	}

	/** Inspect git diff of a worker's isolated worktree. */
	async diffWorktree(workerId: string): Promise<WorktreeDiffSummary> {
		const record = this.workers.get(workerId);
		if (!record) throw new Error(`Worker "${workerId}" not found`);
		return diffWorkerWorktree(record.workspace);
	}

	/** Merge a worker's isolated worktree branch back into the parent repository. */
	async mergeWorktree(workerId: string, commitMessage?: string): Promise<WorktreeMergeResult> {
		const record = this.workers.get(workerId);
		if (!record) throw new Error(`Worker "${workerId}" not found`);
		return mergeWorkerWorktree(record.workspace, { commitMessage });
	}

	/** Stop a worker process and optionally clean up its worktree. */
	async stopWorker(
		workerId: string,
		options: { cleanupWorktree?: boolean; deleteBranch?: boolean } = {},
	): Promise<void> {
		const record = this.workers.get(workerId);
		if (!record) return;
		await record.worker.stop();
		record.status = record.lastResult?.status ?? "aborted";
		if (options.cleanupWorktree) {
			await cleanupWorkerWorktree(record.workspace, { deleteBranch: options.deleteBranch });
		}
		this.notifyChange();
	}

	/** Gracefully shut down all workers and clean up worktrees on session exit. */
	async shutdownAll(): Promise<void> {
		const all = Array.from(this.workers.values());
		await Promise.all(
			all.map(async (record) => {
				try {
					await record.worker.stop();
				} catch {
					// Ignore shutdown errors.
				}
			}),
		);
		this.workers.clear();
		this.notifyChange();
	}

	/** Aggregate live metrics across all managed workers for status displays. */
	aggregateMetrics(): WorkerUsageMetrics {
		const total: WorkerUsageMetrics = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			reasoningTokens: 0,
			totalTokens: 0,
			cost: 0,
			contextTokens: 0,
			turns: 0,
			elapsedMs: 0,
		};
		for (const rec of this.workers.values()) {
			const m = rec.lastResult?.usage ?? rec.worker.metrics;
			total.input += m.input;
			total.output += m.output;
			total.cacheRead += m.cacheRead;
			total.cacheWrite += m.cacheWrite;
			total.reasoningTokens += m.reasoningTokens;
			total.totalTokens += m.totalTokens;
			total.cost += m.cost;
			total.contextTokens = Math.max(total.contextTokens, m.contextTokens);
			total.turns += m.turns;
			total.elapsedMs = Math.max(total.elapsedMs, m.elapsedMs);
		}
		return total;
	}
}
