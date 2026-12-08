/**
 * Built-in `builtin:swarm` extension: supervised blackboard multi-agent swarm layered cleanly
 * on top of `builtin:subagent`'s isolated RPC worker runtime and GB10 slot scheduler.
 */

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { getSharedSubagentManager } from "../subagent/manager.ts";
import { SwarmOrchestrator } from "./orchestrator.ts";
import { registerSwarmTools } from "./tools.ts";
import { registerSwarmUi } from "./ui.ts";

export { rankDocumentsBm25 } from "./bm25-fallback.ts";
export { SwarmIpcClient } from "./ipc-client.ts";
export { buildShortSocketPath, SwarmIpcServer } from "./ipc-server.ts";
export {
	type SwarmInitOptions,
	SwarmOrchestrator,
	SwarmRun,
	type SwarmSpawnWorkerSpec,
	type SwarmWorkerHandle,
} from "./orchestrator.ts";
export {
	describeArtifactFile,
	frameUntrustedPost,
	frameUntrustedSearchHits,
	MAX_INLINE_BOARD_BODY_BYTES,
	NeutralAliasRegistry,
	redactSecrets,
	sha256File,
	sha256Hex,
	spillBodyToArtifactIfLarge,
} from "./security.ts";
export { validateStateContract } from "./state-contracts.ts";
export { SwarmSubstrate } from "./substrate.ts";
export { analyzeMastHeuristics, buildCoordinationGraph, type CoordinationGraphExport } from "./telemetry.ts";
export * from "./types.ts";
export { runObjectiveVerification, runOracleVerification } from "./verifier.ts";

const MAX_RECURSION_DEPTH = 1;

const SWARM_TOP_RULES = [
	"AUTONOMOUS SWARM RULE: Whenever a task spans 2+ independent modules, packages, or subsystems with disjoint files/tests (whether implementing a multi-module spec OR diagnosing & fixing multiple failing packages), do NOT read and edit them sequentially in the parent. Launch a Supervised Blackboard Swarm up front: `swarm_init` -> `swarm_spawn` (one isolated worktree `implementer` per module with its `oracleCommand`; waits automatically by default, zero polling) -> `swarm_merge_worktree(workerId: 'all')` (verifies every worktree oracle & merges) -> final integration test -> `swarm_stop`.",
	"NEVER call `swarm_init` for a 1-file or tightly coupled sequential task, or for a pure read-only multi-file audit (use parallel `subagent` scouts for read-only audits).",
] as const;

export default function swarmExtension(pi: ExtensionAPI): void {
	// Never expose swarm coordinator tools inside spawned child worker processes.
	const depth = Number(process.env.PI_WORKER_DEPTH ?? "0");
	if (Number.isFinite(depth) && depth >= MAX_RECURSION_DEPTH) {
		return;
	}

	const subagentManager = getSharedSubagentManager(pi);
	const orchestrator = new SwarmOrchestrator(pi, subagentManager);

	registerSwarmTools(pi, orchestrator);
	registerSwarmUi(pi, orchestrator);

	// Inject concise top-of-prompt rules (APC-cached inside `<rules>`) + dynamic pinned State of Play when active.
	pi.on("before_agent_start", (event) => {
		for (const rule of SWARM_TOP_RULES) {
			if (!event.systemPromptOptions.promptGuidelines.includes(rule)) {
				event.systemPromptOptions.promptGuidelines.push(rule);
			}
		}
		const run = orchestrator.currentRun;
		if (!run) {
			delete event.systemPromptOptions.sections["swarm-coordinator-state"];
			return;
		}
		event.systemPromptOptions.sections["swarm-coordinator-state"] = [
			"## Active Swarm Coordinator State",
			run.substrate.buildPinnedStateOfPlay(),
			"Verify via `swarm_verify` or `swarm_merge_worktree(workerId: 'all')` before concluding.",
		].join("\n");
	});

	pi.on("session_shutdown", async () => {
		await orchestrator.stopRun();
	});
}
