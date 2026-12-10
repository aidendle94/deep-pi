/**
 * Built-in `builtin:subagent` extension: strongly isolated OS-process subagents engineered
 * around the local DeepSeek V4.1 server (`192.168.50.176:8000`).
 */

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { getSharedSubagentManager } from "./manager.ts";
import { registerSubagentTools } from "./tools.ts";
import { registerSubagentUi } from "./ui.ts";

export {
	checkWorkerBudget,
	DEFAULT_MAX_TURNS,
	DEFAULT_SOFT_CONTEXT_CAP,
	formatCompactTokens,
	formatWorkerMetrics,
	recordWorkerUsageToParent,
} from "./budget.ts";
export {
	buildIsolationLaunchCommand,
	generateSeatbeltProfile,
	isSeatbeltAvailable,
	resolveDefaultIsolationTier,
	scrubWorkerEnv,
} from "./isolation.ts";
export {
	getSharedSubagentManager,
	type ManagedWorkerRecord,
	type RunWorkerRequest,
	resolveWorkerModel,
	SubagentManager,
} from "./manager.ts";
export { BUILTIN_AGENT_PROFILES, discoverAgentProfiles } from "./profiles.ts";
export { IsolatedRpcWorker } from "./rpc-worker.ts";
export {
	DEFAULT_MAX_CONCURRENT_WORKERS,
	DEFAULT_PREFIX_STAGGER_MS,
	HARD_MAX_CONCURRENT_WORKERS,
	InferenceSlotScheduler,
	type SlotLease,
} from "./scheduler.ts";
export * from "./types.ts";
export {
	cleanupWorkerWorktree,
	detectGitRepoRoot,
	diffWorkerWorktree,
	mergeWorkerWorktree,
	type PreparedWorkspace,
	prepareWorkerWorkspace,
	snapshotWorktreeChanges,
	type WorktreeDiffSummary,
	type WorktreeMergeResult,
} from "./workspace.ts";

const MAX_RECURSION_DEPTH = 1;

const SUBAGENT_TOP_RULES = [
	"CONTEXT PROTECTION RULE: Never scan, trace, or audit 4+ files directly in the parent session via `read` or `bash` (`cat`/`grep`/`rg`/`node` scripts). Delegate immediately to `subagent` (`action: 'parallel'` with 2–3 `scout` workers, `thinkingLevel: 'off'` for fast recon, or `explorer` for deep multi-hop tracing) BEFORE reading files in the parent. When scouts return verified `file:line` + snippets, trust them directly instead of re-running `bash` to double-check.",
	"INDEPENDENT REVIEW RULE: When asked to implement and thoroughly review/harden security-sensitive or subtle edge-case code, delegate an independent fresh-context `subagent` (`action: 'single'`, `agent: 'reviewer'`) on the finished code to catch bypasses before concluding.",
	"OVERLAP BACKGROUND WORK: When an independent recon, review, or scoped subtask can run while you continue editing or inspecting other files, launch it non-blocking with `subagent(action: 'spawn')` (auto-notifies on completion, or collect with `action: 'wait'`) instead of idling.",
	"DIRECT SINGLE-FILE RULE: For small 1-file or tightly coupled sequential fixes, edit and test directly — do NOT spawn subagents or a swarm.",
] as const;

export default function subagentExtension(pi: ExtensionAPI): void {
	// Prevent unbounded recursive spawning inside child worker processes.
	const depth = Number(process.env.PI_WORKER_DEPTH ?? "0");
	if (Number.isFinite(depth) && depth >= MAX_RECURSION_DEPTH) {
		return;
	}

	const manager = getSharedSubagentManager(pi);
	registerSubagentTools(pi, manager);
	registerSubagentUi(pi, manager);

	pi.on("before_agent_start", (event) => {
		for (const rule of SUBAGENT_TOP_RULES) {
			if (!event.systemPromptOptions.promptGuidelines.includes(rule)) {
				event.systemPromptOptions.promptGuidelines.push(rule);
			}
		}
	});

	pi.on("session_shutdown", async () => {
		await manager.shutdownAll();
	});
}
