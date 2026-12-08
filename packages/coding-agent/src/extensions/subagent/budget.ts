/**
 * Token, reasoning, KV-context, and turn budget guards + usage formatting and `pi.appendUsage()` rollup.
 * Tuned for local DeepSeek V4.1 inference where KV context pressure, prefix cache-hit ratio, and
 * wall-clock throughput (tok/s) matter more than marginal dollar billing.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { cacheHitRatio, type WorkerBudgetConfig, type WorkerUsageMetrics } from "./types.ts";

export const DEFAULT_SOFT_CONTEXT_CAP = 131_072; // 128k soft cap out of 1M to keep GB10 KV headroom healthy
export const DEFAULT_MAX_TURNS = 24;
export const DEFAULT_WORKER_TIMEOUT_MS = 10 * 60 * 1000;

export type BudgetCheckResult =
	| { kind: "ok" }
	| { kind: "exceeded"; reason: string; metric: "turns" | "tokens" | "context" | "timeout" };

/** Format token counts compactly (e.g. `12.4k`, `1.2M`). */
export function formatCompactTokens(count: number): string {
	if (count < 1_000) return String(Math.round(count));
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(2)}M`;
}

/** Format worker metrics emphasizing DeepSeek V4.1 local signals (cache hit %, context, tok/s). */
export function formatWorkerMetrics(usage: WorkerUsageMetrics, modelLabel?: string): string {
	const parts: string[] = [];
	if (usage.turns > 0) parts.push(`${usage.turns}t`);
	if (usage.input > 0 || usage.cacheRead > 0) {
		const hitPct = Math.round(cacheHitRatio(usage) * 100);
		parts.push(`in:${formatCompactTokens(usage.input + usage.cacheRead)}(${hitPct}%hit)`);
	}
	if (usage.output > 0) {
		parts.push(`out:${formatCompactTokens(usage.output)}`);
	}
	if (usage.contextTokens > 0) {
		parts.push(`ctx:${formatCompactTokens(usage.contextTokens)}`);
	}
	if (usage.elapsedMs > 500 && usage.output > 0) {
		const tokPerSec = Math.round((usage.output / usage.elapsedMs) * 1000);
		parts.push(`${tokPerSec}tok/s`);
	}
	if (usage.cost > 0) {
		parts.push(`$${usage.cost.toFixed(4)}`);
	}
	if (modelLabel) {
		parts.push(modelLabel);
	}
	return parts.join(" ");
}

/** Check whether a worker's live usage has breached any configured budget cap. */
export function checkWorkerBudget(
	usage: WorkerUsageMetrics,
	budget: WorkerBudgetConfig | undefined,
): BudgetCheckResult {
	const maxTurns = budget?.maxTurns ?? DEFAULT_MAX_TURNS;
	if (maxTurns > 0 && usage.turns >= maxTurns) {
		return {
			kind: "exceeded",
			metric: "turns",
			reason: `Worker reached max turns (${usage.turns}/${maxTurns})`,
		};
	}

	if (budget?.maxTotalTokens && budget.maxTotalTokens > 0 && usage.totalTokens >= budget.maxTotalTokens) {
		return {
			kind: "exceeded",
			metric: "tokens",
			reason: `Worker exceeded total token budget (${formatCompactTokens(usage.totalTokens)}/${formatCompactTokens(budget.maxTotalTokens)})`,
		};
	}

	const maxContext = budget?.maxContextTokens ?? DEFAULT_SOFT_CONTEXT_CAP;
	if (maxContext > 0 && usage.contextTokens >= maxContext) {
		return {
			kind: "exceeded",
			metric: "context",
			reason: `Worker exceeded KV-safe context ceiling (${formatCompactTokens(usage.contextTokens)}/${formatCompactTokens(maxContext)})`,
		};
	}

	const timeoutMs = budget?.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
	if (timeoutMs > 0 && usage.elapsedMs >= timeoutMs) {
		return {
			kind: "exceeded",
			metric: "timeout",
			reason: `Worker exceeded wall-clock timeout (${Math.round(usage.elapsedMs / 1000)}s/${Math.round(timeoutMs / 1000)}s)`,
		};
	}

	return { kind: "ok" };
}

/** Convert WorkerUsageMetrics into Pi's canonical Usage structure and record it in the parent session. */
export function recordWorkerUsageToParent(
	pi: ExtensionAPI,
	options: {
		kind: "subagent" | "swarm";
		provider: string;
		model: string;
		note: string;
		metrics: WorkerUsageMetrics;
	},
): void {
	const { metrics } = options;
	if (metrics.totalTokens <= 0 && metrics.input <= 0 && metrics.output <= 0 && metrics.cacheRead <= 0) {
		return;
	}
	const usage: Usage = {
		input: metrics.input,
		output: metrics.output,
		cacheRead: metrics.cacheRead,
		cacheWrite: metrics.cacheWrite,
		totalTokens: metrics.totalTokens || metrics.input + metrics.output + metrics.cacheRead + metrics.cacheWrite,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: metrics.cost,
		},
	};
	pi.appendUsage({
		kind: options.kind,
		provider: options.provider,
		model: options.model,
		usage,
		note: options.note,
	});
}
