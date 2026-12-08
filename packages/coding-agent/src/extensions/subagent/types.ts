/**
 * Shared types for Layer 1 (isolated RPC worker runtime) and Layer 2 (`builtin:subagent`).
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type IsolationTier = "seatbelt" | "docker" | "process";
export type WorkspaceMode = "worktree" | "inherit";
export type NetworkPolicy = "inference-only" | "full" | "none";
export type WorkerStatus = "queued" | "starting" | "running" | "idle" | "completed" | "failed" | "aborted";

export interface WorkerUsageMetrics {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoningTokens: number;
	totalTokens: number;
	cost: number;
	contextTokens: number;
	turns: number;
	elapsedMs: number;
}

export function createEmptyUsageMetrics(): WorkerUsageMetrics {
	return {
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
}

/** Return prefix cache hit ratio in [0, 1] when input tokens are present. */
export function cacheHitRatio(usage: WorkerUsageMetrics): number {
	const totalPrompt = usage.input + usage.cacheRead;
	if (totalPrompt <= 0) return 0;
	return usage.cacheRead / totalPrompt;
}

export interface WorkerBudgetConfig {
	/** Soft per-worker context ceiling (default 128k out of DeepSeek V4.1's 1M to protect GB10 KV cache). */
	maxContextTokens?: number;
	/** Hard total token cap for the worker across turns. */
	maxTotalTokens?: number;
	/** Hard turn cap for the worker. */
	maxTurns?: number;
	/** Hard wall-clock timeout in ms. */
	timeoutMs?: number;
}

export interface AgentProfile {
	name: string;
	description: string;
	tools: string[];
	readOnly: boolean;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	workspaceMode?: WorkspaceMode;
	networkPolicy?: NetworkPolicy;
	defaultMaxTurns?: number;
	defaultTimeoutMs?: number;
	systemPrompt: string;
	source: "builtin" | "user" | "project";
	filePath?: string;
}

export interface WorkerLaunchSpec {
	workerId: string;
	profileName: string;
	readOnly: boolean;
	cwd: string;
	sessionDir: string;
	provider: string;
	modelId: string;
	thinkingLevel: ThinkingLevel;
	tools: string[];
	systemPrompt: string;
	/** Optional shared static prefix written ahead of worker-specific prompt for APC KV-cache reuse. */
	sharedPrefix?: string;
	isolation: IsolationTier;
	workspaceMode: WorkspaceMode;
	networkPolicy: NetworkPolicy;
	/** Optional host Unix domain socket path for authenticated swarm blackboard IPC. */
	swarmSocketPath?: string;
	/** Optional 256-bit capability token for swarm IPC authentication. */
	swarmWorkerToken?: string;
	/** Optional neutral alias assigned by the host (e.g. `worker-a`). */
	swarmAlias?: string;
	/** Additional provider API key env vars allowed through env scrubbing for non-local providers. */
	passthroughEnv?: Record<string, string>;
	budget?: WorkerBudgetConfig;
	/** Current worker recursion depth (1 = child of root session). */
	depth: number;
	/** Docker image name when isolation === "docker". */
	dockerImage?: string;
	/** Optional override for the inference server URL (defaults to DeepSeek V4.1 LAN endpoint). */
	inferenceServerUrl?: string;
}

export type WorkerStreamEvent =
	| { kind: "status"; workerId: string; status: WorkerStatus; detail?: string }
	| { kind: "text_delta"; workerId: string; delta: string }
	| { kind: "thinking_delta"; workerId: string; delta: string }
	| { kind: "tool_start"; workerId: string; toolName: string; args: Record<string, unknown> }
	| { kind: "tool_end"; workerId: string; toolName: string; isError: boolean }
	| { kind: "usage"; workerId: string; usage: WorkerUsageMetrics }
	| { kind: "stderr"; workerId: string; text: string };

export interface WorkerRunResult {
	workerId: string;
	profileName: string;
	task: string;
	status: "completed" | "failed" | "aborted";
	output: string;
	error?: string;
	stderr: string;
	provider: string;
	modelId: string;
	thinkingLevel: ThinkingLevel;
	isolation: IsolationTier;
	workspaceMode: WorkspaceMode;
	worktreePath?: string;
	worktreeBranch?: string;
	sessionFile?: string;
	usage: WorkerUsageMetrics;
	toolCalls: Array<{ name: string; args: Record<string, unknown>; isError: boolean }>;
}
