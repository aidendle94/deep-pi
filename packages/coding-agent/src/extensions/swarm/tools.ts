/**
 * Coordinator tools (`swarm_*`) registered in the parent Pi session by `builtin:swarm`.
 */

import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { renderMermaidTerminal } from "./graph-render.ts";
import type { SwarmOrchestrator } from "./orchestrator.ts";
import { frameUntrustedPost, frameUntrustedSearchHits } from "./security.ts";
import type { RankedSearchHit, VerificationRecord } from "./types.ts";

const EffortTierEnum = Type.Union([Type.Literal("small"), Type.Literal("medium"), Type.Literal("large")], {
	description: "Effort tier: small (2 workers), medium (3-4 workers), large (up to 6 workers)",
});
const PostKindEnum = Type.Union(
	[
		Type.Literal("finding"),
		Type.Literal("hypothesis"),
		Type.Literal("decision"),
		Type.Literal("blocker"),
		Type.Literal("artifact"),
		Type.Literal("review"),
	],
	{ description: "Board post category" },
);
const SchemaIdEnum = Type.Union(
	[Type.Literal("swarm.goal"), Type.Literal("swarm.task"), Type.Literal("swarm.decision")],
	{
		description: "Typed state schema ID",
	},
);
const IsolationEnum = Type.Union([Type.Literal("seatbelt"), Type.Literal("docker"), Type.Literal("process")]);
const WorkspaceEnum = Type.Union([Type.Literal("worktree"), Type.Literal("inherit")]);
const NetworkEnum = Type.Union([Type.Literal("inference-only"), Type.Literal("full"), Type.Literal("none")]);
const ThinkingEnum = Type.Union([
	Type.Literal("off"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("max"),
]);
const VerifyTargetEnum = Type.Union([
	Type.Literal("post"),
	Type.Literal("state"),
	Type.Literal("worktree"),
	Type.Literal("run"),
]);

const SwarmWorkerSpecSchema = Type.Object({
	taskId: Type.String({ description: "Short unique task slug (e.g. 'auth-audit', 'fix-parser')" }),
	title: Type.String({ description: "Short task title" }),
	agent: Type.String({ description: "Profile name: scout, explorer, implementer, reviewer, verifier" }),
	objective: Type.String({ description: "Clear, concrete task objective" }),
	boundaries: Type.Array(Type.String(), {
		description: "Explicit file/directory/scope boundaries so workers do not duplicate or collide",
	}),
	expectedOutputs: Type.Array(Type.String(), {
		description: "Concrete artifacts, board posts, or test outputs expected",
	}),
	oracleCommand: Type.Optional(
		Type.String({ description: "Deterministic shell verification command (Tier 1 oracle)" }),
	),
	thinkingLevel: Type.Optional(ThinkingEnum),
	workspaceMode: Type.Optional(WorkspaceEnum),
	isolation: Type.Optional(IsolationEnum),
	networkPolicy: Type.Optional(NetworkEnum),
	provider: Type.Optional(
		Type.String({
			description:
				"Provider ID override (default: deepseek-local). Workers do not see providers from the coordinator's models.json, so do not pass the coordinator's own provider.",
		}),
	),
	model: Type.Optional(Type.String({ description: "Model ID override (default: deepseek-v4.1-flash)" })),
	maxTurns: Type.Optional(Type.Number()),
});

export function registerSwarmTools(pi: ExtensionAPI, orchestrator: SwarmOrchestrator): void {
	pi.registerTool({
		name: "swarm_init",
		label: "Swarm Init",
		description:
			"Initialize a supervised blackboard swarm run (SQLite FTS5 substrate + authenticated 0600 Unix IPC socket + shared APC KV prefix for DeepSeek V4.1). Only use when the task decomposes into genuinely parallel or independent sub-problems.",
		promptSnippet:
			"PREFERRED for 2+ independent modules/packages/subsystems: start a supervised blackboard swarm with isolated parallel worktree workers and oracle-first verification.",
		promptGuidelines: [
			"Before calling `swarm_init`, check decomposability: if the task is sequential single-artifact work, solve it directly or with one scout instead of a swarm.",
			"Keep teams small (N=3-5, hard cap 6) and diversify by disjoint scope, tool profile, and thinking level.",
			"Provide `sharedRepoContext` once at `swarm_init` so all workers share an identical APC KV-cache prefix on DeepSeek V4.1.",
			"Synthesize competing worker outputs by executable oracle results and verified artifacts — never average unverified prose.",
		],
		parameters: Type.Object({
			objective: Type.String({ description: "Overall objective the coordinator is accountable for" }),
			acceptanceCriteria: Type.Array(Type.String(), { description: "Concrete verifiable acceptance criteria" }),
			effortTier: EffortTierEnum,
			decomposabilityRationale: Type.String({
				description: "Explain why this task splits into independent parallel subtasks rather than sequential work",
			}),
			maxConcurrentWorkers: Type.Optional(
				Type.Number({ description: "Active GB10 concurrency slots (default: 2-4 by effort tier, max 6)" }),
			),
			maxTotalTokens: Type.Optional(Type.Number({ description: "Hard run-wide token budget ceiling" })),
			sharedRepoContext: Type.Optional(
				Type.String({
					description: "Static repo overview shared identically across workers for KV prefix caching",
				}),
			),
		}),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const info = await orchestrator.initRun(params, ctx);
			const lines = [
				`Initialized swarm run \`${info.runId}\` (FTS5=${info.fts5Enabled ? "enabled" : "BM25-fallback"}, maxConcurrent=${info.maxConcurrent}, recommendedWorkers=${info.recommendedWorkers}).`,
				`Run dir: ${info.runDir}`,
				`IPC socket: ${info.socketPath} (0600, capability-token auth)`,
				info.decomposabilityWarning ? `Warning: ${info.decomposabilityWarning}` : undefined,
			].filter(Boolean);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: info,
			};
		},
		renderCall: (args, theme) =>
			new Text(
				`${theme.fg("toolTitle", theme.bold("swarm_init"))} ${theme.fg("accent", `[${args.effortTier}]`)} ${args.objective.slice(0, 70)}`,
				0,
				0,
			),
		renderResult: (result, _options, theme) => {
			const info = result.details as {
				runId?: string;
				fts5Enabled?: boolean;
				maxConcurrent?: number;
				socketPath?: string;
			};
			if (!info?.runId) return new Text(theme.fg("toolOutput", "(initialized)"), 0, 0);
			return new Text(
				`${theme.fg("success", "◆")} ${theme.fg("accent", theme.bold(info.runId))} ${theme.fg("muted", `FTS5:${info.fts5Enabled ? "on" : "fallback"} · slots:${info.maxConcurrent} · ipc:0600`)}`,
				0,
				0,
			);
		},
	});

	pi.registerTool({
		name: "swarm_spawn",
		label: "Swarm Spawn",
		description:
			"Spawn one or more strongly isolated swarm workers (Seatbelt/Docker + git worktree or lease-guarded inherit) connected to the active blackboard. Defaults to `wait: true` so all workers run concurrently and return status, changed files, and summaries in ONE call (no polling).",
		parameters: Type.Object({
			workers: Type.Array(SwarmWorkerSpecSchema, {
				description: "Typed worker briefs (1 to 6 total per swarm run)",
			}),
			wait: Type.Optional(
				Type.Boolean({
					description:
						"Wait for all spawned workers to settle and return their results in this call (default: true). Pass false only for fire-and-forget background execution.",
				}),
			),
		}),
		execute: async (_id, params, signal, _onUpdate, ctx) => {
			const shouldWait = params.wait !== false;
			const spawned = await orchestrator.spawnWorkers(params.workers, ctx, {
				wait: shouldWait,
				signal,
			});
			const lines = [
				shouldWait
					? `Spawned and completed ${spawned.length} isolated swarm worker(s):`
					: `Spawned ${spawned.length} isolated swarm worker(s):`,
				...spawned.map((s) => {
					const st = s.status ? ` [${s.status}]` : "";
					const files = s.changedFiles && s.changedFiles.length > 0 ? ` files=[${s.changedFiles.join(", ")}]` : "";
					const head = `- ${s.alias} (${s.workerId})${st} -> ${s.taskKey} [${s.workspaceMode}${s.branch ? ` branch=${s.branch}` : ""}]${files}`;
					return s.summary ? `${head}\n  ${s.summary.replace(/\n+/g, "\n  ")}` : head;
				}),
				...(shouldWait
					? []
					: [
							"",
							"Workers are executing in the background. Call `swarm_wait` to await them or wait for completion notifications.",
						]),
			];
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { spawned },
			};
		},
		renderCall: (args, theme) =>
			new Text(
				`${theme.fg("toolTitle", theme.bold("swarm_spawn"))} ${theme.fg("accent", `${args.workers.length} worker(s)${args.wait === false ? " (async)" : ""}`)}`,
				0,
				0,
			),
		renderResult: (result, _options, theme) => {
			const spawned = (
				result.details as {
					spawned?: Array<{
						alias: string;
						workerId: string;
						taskKey: string;
						workspaceMode: string;
						branch?: string;
						status?: string;
					}>;
				}
			)?.spawned;
			if (!spawned || spawned.length === 0) return new Text(theme.fg("muted", "No workers spawned."), 0, 0);
			const container = new Container();
			for (const s of spawned) {
				const wt = s.branch ? ` branch:${s.branch}` : "";
				const st =
					s.status === "completed"
						? theme.fg("success", "✓")
						: s.status === "failed" || s.status === "aborted"
							? theme.fg("error", "✗")
							: theme.fg("accent", "▸");
				container.addChild(
					new Text(
						`${st} ${theme.fg("accent", theme.bold(s.alias))} ${theme.fg("dim", `(${s.workerId})`)} → ${theme.fg("text", s.taskKey)} ${theme.fg("muted", `[${s.workspaceMode}${wt}]`)}`,
						0,
						0,
					),
				);
			}
			return container;
		},
	});

	pi.registerTool({
		name: "swarm_wait",
		label: "Swarm Wait",
		description:
			"Wait for active swarm workers (all by default, or specific `workerIds`) to settle and return their status, changed files, metrics, and summaries.",
		parameters: Type.Object({
			workerIds: Type.Optional(
				Type.Array(Type.String(), { description: "Specific worker IDs to wait for (omit to wait for all)" }),
			),
		}),
		execute: async (_id, params, signal) => {
			const settled = await orchestrator.waitForWorkers(params.workerIds, signal);
			if (settled.length === 0) {
				return { content: [{ type: "text", text: "No swarm workers to wait for." }], details: { settled } };
			}
			const lines = settled.map(
				(s) =>
					`### ${s.alias} (${s.workerId}) — ${s.status.toUpperCase()} | ${s.metrics}\nTask: ${s.taskKey}${s.branch ? ` | branch=${s.branch}` : ""}${s.changedFiles.length > 0 ? ` | changed=[${s.changedFiles.join(", ")}]` : ""}\n${s.summary}`,
			);
			return {
				content: [{ type: "text", text: lines.join("\n\n---\n\n") }],
				details: { settled },
			};
		},
		renderCall: (args, theme) =>
			new Text(
				`${theme.fg("toolTitle", theme.bold("swarm_wait"))} ${theme.fg("accent", args.workerIds?.length ? `${args.workerIds.length} worker(s)` : "all")}`,
				0,
				0,
			),
	});

	pi.registerTool({
		name: "swarm_board_search",
		label: "Swarm Board Search",
		description:
			"Search the active swarm blackboard with bounded O(k) reads ranked by BM25 relevance × citations × verification status.",
		parameters: Type.Object({
			query: Type.String({ description: "Search query (empty string returns top-cited recent posts)" }),
			k: Type.Optional(Type.Number({ description: "Max posts to return (default 5, max 10)" })),
			kindFilter: Type.Optional(PostKindEnum),
		}),
		execute: async (_id, params) => {
			const hits = orchestrator.boardSearch(params.query, params.k, params.kindFilter);
			return {
				content: [{ type: "text", text: frameUntrustedSearchHits(params.query, hits) }],
				details: { count: hits.length, ids: hits.map((h) => h.post.id), hits },
			};
		},
		renderCall: (args, theme) =>
			new Text(
				`${theme.fg("toolTitle", theme.bold("swarm_board_search"))} ${theme.fg("accent", JSON.stringify(args.query))} ${theme.fg("dim", `k=${args.k ?? 5}`)}`,
				0,
				0,
			),
		renderResult: (result, { expanded }, theme) => {
			const hits = (result.details as { hits?: RankedSearchHit[] })?.hits ?? [];
			if (hits.length === 0) return new Text(theme.fg("muted", "No matching board posts."), 0, 0);
			const container = new Container();
			for (const hit of hits) {
				const p = hit.post;
				const ver =
					p.verified === "accepted" || p.verified === "oracle_passed"
						? theme.fg("success", `✓${p.verified}`)
						: p.verified === "oracle_failed"
							? theme.fg("error", "✗failed")
							: theme.fg("dim", "·unverified");
				container.addChild(
					new Text(
						`${theme.fg("accent", p.id)} ${theme.fg("warning", `★${p.citations}`)} ${ver} ${theme.fg("muted", p.authorAlias)} ${p.title}`,
						0,
						0,
					),
				);
				if (expanded) {
					container.addChild(new Text(`  ${theme.fg("toolOutput", hit.excerpt)}`, 0, 0));
				}
			}
			return container;
		},
	});

	pi.registerTool({
		name: "swarm_board_visit",
		label: "Swarm Board Visit",
		description: "Read one swarm blackboard post in full by its ID (e.g. P001).",
		parameters: Type.Object({
			postId: Type.String({ description: "Board post ID" }),
		}),
		execute: async (_id, params) => {
			const post = orchestrator.boardVisit(params.postId);
			if (!post) {
				const details: { found: boolean; postId?: string } = { found: false };
				return { content: [{ type: "text", text: `Post ${params.postId} not found.` }], details };
			}
			const details: { found: boolean; postId?: string } = { found: true, postId: post.id };
			return {
				content: [{ type: "text", text: frameUntrustedPost(post) }],
				details,
			};
		},
	});

	pi.registerTool({
		name: "swarm_board_publish",
		label: "Swarm Board Publish",
		description: "Publish a coordinator decision, directive, or synthesis reference to the shared blackboard.",
		parameters: Type.Object({
			kind: PostKindEnum,
			title: Type.String(),
			body: Type.String(),
			tags: Type.Optional(Type.Array(Type.String())),
			refs: Type.Optional(Type.Array(Type.String())),
			artifactPaths: Type.Optional(Type.Array(Type.String())),
		}),
		execute: async (_id, params) => {
			const post = orchestrator.boardPublish(params);
			return {
				content: [{ type: "text", text: `Coordinator published ${post.id}.` }],
				details: { postId: post.id },
			};
		},
	});

	pi.registerTool({
		name: "swarm_state_get",
		label: "Swarm State Get",
		description: "Inspect typed swarm state entries (`goal`, `task:*`, `decision:*`) and their current versions.",
		parameters: Type.Object({
			key: Type.Optional(Type.String({ description: "Specific key or omit for all" })),
		}),
		execute: async (_id, params) => {
			const entries = orchestrator.stateGet(params.key);
			return {
				content: [{ type: "text", text: JSON.stringify(entries, null, 2) }],
				details: { count: entries.length },
			};
		},
	});

	pi.registerTool({
		name: "swarm_state_patch",
		label: "Swarm State Patch",
		description:
			"Commit a schema-validated typed state update as coordinator (enforces TypeBox schemas, optimistic version concurrency, and oracle verification preconditions).",
		parameters: Type.Object({
			key: Type.String(),
			schemaId: SchemaIdEnum,
			value: Type.Record(Type.String(), Type.Unknown()),
			expectedVersion: Type.Number(),
			reason: Type.String(),
		}),
		execute: async (_id, params) => {
			const res = orchestrator.statePatch(params);
			if (res.kind === "rejected") {
				return { content: [{ type: "text", text: `REJECTED: ${res.error}` }], details: res };
			}
			return {
				content: [{ type: "text", text: `Committed ${res.entry?.key} at v${res.entry?.version}.` }],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "swarm_verify",
		label: "Swarm Verify",
		description:
			"Run the two-tier verification gate: Tier 1 executable shell oracle (tests/typecheck/repro) and optional Tier 2 fresh-context adversarial verifier (thinking=max).",
		parameters: Type.Object({
			targetType: VerifyTargetEnum,
			targetId: Type.String({ description: "Post ID, state key (e.g. task:fix-auth), workerId, or runId" }),
			oracleCommand: Type.Optional(Type.String({ description: "Shell command for Tier 1 deterministic oracle" })),
			workerId: Type.Optional(Type.String({ description: "Run verification inside this worker's worktree cwd" })),
			runObjectiveVerifier: Type.Optional(
				Type.Boolean({ description: "Also spawn a fresh-context adversarial verifier (thinking=max)" }),
			),
			artifactPaths: Type.Optional(Type.Array(Type.String())),
		}),
		execute: async (_id, params, signal, _onUpdate, ctx) => {
			const res = await orchestrator.verify(params, ctx, signal);
			const sections: string[] = [];
			if (res.oracle) {
				sections.push(`### Tier 1 Oracle (${res.oracle.id})\n${res.oracle.summary}`);
			}
			if (res.objective) {
				sections.push(`### Tier 2 Objective Verifier (${res.objective.id})\n${res.objective.summary}`);
			}
			if (sections.length === 0) {
				sections.push("No verification ran: provide `oracleCommand` and/or `runObjectiveVerifier: true`.");
			}
			return {
				content: [{ type: "text", text: sections.join("\n\n") }],
				details: res,
			};
		},
		renderCall: (args, theme) =>
			new Text(
				`${theme.fg("toolTitle", theme.bold("swarm_verify"))} ${theme.fg("accent", `${args.targetType}:${args.targetId}`)}${args.oracleCommand ? theme.fg("dim", ` $ ${args.oracleCommand.slice(0, 50)}`) : ""}`,
				0,
				0,
			),
		renderResult: (result, { expanded }, theme) => {
			const details = result.details as { oracle?: VerificationRecord; objective?: VerificationRecord };
			const container = new Container();
			const renderTier = (label: string, rec: VerificationRecord) => {
				const badge = rec.passed ? theme.fg("success", "✓ PASS") : theme.fg("error", "✗ FAIL");
				const code = rec.exitCode !== undefined ? theme.fg("dim", ` (exit ${rec.exitCode})`) : "";
				container.addChild(
					new Text(
						`${badge} ${theme.fg("accent", `${label} ${rec.id}`)}${code} ${theme.fg("muted", rec.command ?? "")}`,
						0,
						0,
					),
				);
				if (expanded) {
					container.addChild(new Text(`  ${theme.fg("toolOutput", rec.summary.slice(0, 1000))}`, 0, 0));
				}
			};
			if (details?.oracle) renderTier("Oracle", details.oracle);
			if (details?.objective) renderTier("Objective", details.objective);
			if (!details?.oracle && !details?.objective) {
				container.addChild(new Text(theme.fg("muted", "No verification executed."), 0, 0));
			}
			return container;
		},
	});

	pi.registerTool({
		name: "swarm_merge_worktree",
		label: "Swarm Merge Worktree",
		description:
			"Inspect or merge swarm worker worktree branches into the parent branch. Pass `workerId: 'all'` to automatically run each worker's registered Tier 1 oracle and merge every passing worktree in one call.",
		parameters: Type.Object({
			workerId: Type.String({
				description: "Swarm worker ID, or `'all'` to verify & merge all worktree workers sequentially",
			}),
			dryRunDiffOnly: Type.Optional(Type.Boolean({ description: "If true, return diff only without merging" })),
			requireOracleCommand: Type.Optional(
				Type.String({ description: "Run this shell oracle inside the worktree and abort merge if exit != 0" }),
			),
			commitMessage: Type.Optional(Type.String()),
		}),
		execute: async (_id, params) => {
			if (params.workerId === "all") {
				const batch = await orchestrator.mergeAllWorktrees({
					requireOracleCommand: params.requireOracleCommand,
				});
				const details: Record<string, unknown> = { batch };
				if (batch.length === 0) {
					return { content: [{ type: "text", text: "No worktree workers to merge." }], details };
				}
				const lines = batch.map((item) => {
					const ver = item.oracle ? `oracle:${item.oracle.id}=${item.oracle.passed ? "PASS" : "FAIL"} ` : "";
					const m =
						item.merge.kind === "merged"
							? `merged (${item.merge.commitHash.slice(0, 8)})`
							: item.merge.kind === "noop"
								? `noop (${item.merge.reason})`
								: `BLOCKED (${item.merge.message})`;
					return `- ${item.alias} (${item.workerId}) ${item.taskKey}: ${ver}${m}`;
				});
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details,
				};
			}
			if (params.dryRunDiffOnly) {
				const diff = await orchestrator.diffWorktree(params.workerId);
				const details: Record<string, unknown> = { diff };
				return {
					content: [
						{
							type: "text",
							text: `Worktree ${diff.branchName} (${diff.changedFiles.length} files)\n${diff.stat}\n\n\`\`\`diff\n${diff.patch.slice(0, 24_000)}\n\`\`\``,
						},
					],
					details,
				};
			}
			const { merge, oracle } = await orchestrator.mergeWorktree(params.workerId, {
				requireOracleCommand: params.requireOracleCommand,
				commitMessage: params.commitMessage,
			});
			const details: Record<string, unknown> = { merge, oracle };
			const oracleNote = oracle ? `Pre-merge oracle ${oracle.id}: ${oracle.passed ? "PASS" : "FAIL"}\n` : "";
			if (merge.kind === "merged") {
				return {
					content: [
						{
							type: "text",
							text: `${oracleNote}Merged ${merge.branchName} (${merge.fastForward ? "ff" : "merge"} ${merge.commitHash.slice(0, 8)}).`,
						},
					],
					details,
				};
			}
			if (merge.kind === "noop") {
				return {
					content: [{ type: "text", text: `${oracleNote}No changes to merge from ${merge.branchName}.` }],
					details,
				};
			}
			return {
				content: [{ type: "text", text: `${oracleNote}Merge blocked/conflicted: ${merge.message}` }],
				details,
			};
		},
	});

	pi.registerTool({
		name: "swarm_status",
		label: "Swarm Status",
		description:
			"Show active swarm roster, GB10 slot usage, cache-hit metrics, pinned State of Play, and MAST diagnostics.",
		parameters: Type.Object({
			includeGraph: Type.Optional(
				Type.Boolean({ description: "Include Mermaid coordination graph & MAST diagnostics" }),
			),
		}),
		execute: async (_id, params) => {
			let text = orchestrator.formatStatus();
			let mermaid: string | undefined;
			if (params.includeGraph && orchestrator.currentRun) {
				const graph = orchestrator.exportGraph();
				mermaid = graph.mermaid;
				const diagLines =
					graph.diagnostics.length > 0
						? graph.diagnostics.map((d) => `- [${d.code}/${d.severity}] ${d.title}: ${d.detail}`).join("\n")
						: "No MAST warnings detected.";
				text += `\n\n### MAST Diagnostics\n${diagLines}\n\n\`\`\`mermaid\n${graph.mermaid}\n\`\`\``;
			}
			return {
				content: [{ type: "text", text }],
				details: { active: Boolean(orchestrator.currentRun), mermaid },
			};
		},
		renderResult: (result, { expanded }, theme) => {
			const details = result.details as { active?: boolean; mermaid?: string };
			const first = result.content[0];
			const rawText = first?.type === "text" ? first.text : "";
			const container = new Container();
			const summaryLines = rawText.split("```mermaid")[0]?.trim().split("\n") ?? [];
			const visibleLines = expanded ? summaryLines : summaryLines.slice(0, 6);
			for (const line of visibleLines) {
				container.addChild(new Text(theme.fg("toolOutput", line), 0, 0));
			}
			if (details?.mermaid) {
				const rendered = renderMermaidTerminal(details.mermaid, { theme });
				container.addChild(new Text("", 0, 0));
				for (const row of rendered.lines) {
					container.addChild(new Text(row, 0, 0));
				}
			}
			return container;
		},
	});

	pi.registerTool({
		name: "swarm_stop",
		label: "Swarm Stop",
		description: "Stop all active swarm workers, close the Unix IPC server, and close the SQLite blackboard cleanly.",
		parameters: Type.Object({
			cleanupWorktrees: Type.Optional(
				Type.Boolean({ description: "Remove worker git worktrees on stop (default false)" }),
			),
		}),
		execute: async (_id, params) => {
			const runId = orchestrator.currentRun?.runId;
			await orchestrator.stopRun({ cleanupWorktrees: params.cleanupWorktrees === true });
			return {
				content: [{ type: "text", text: runId ? `Stopped swarm run \`${runId}\`.` : "No active swarm run." }],
				details: { runId },
			};
		},
	});
}
