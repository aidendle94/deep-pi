/**
 * `subagent` and `agent_profiles` tool definitions with live streaming updates and TUI renderers.
 */

import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI, ToolDefinition } from "../../core/extensions/types.ts";
import { getMarkdownTheme } from "../../modes/interactive/theme/theme.ts";
import { formatWorkerMetrics } from "./budget.ts";
import type { RunWorkerRequest, SubagentManager } from "./manager.ts";
import { discoverAgentProfiles } from "./profiles.ts";
import type { IsolationTier, NetworkPolicy, WorkerRunResult, WorkspaceMode } from "./types.ts";

const IsolationEnum = Type.Union([Type.Literal("seatbelt"), Type.Literal("docker"), Type.Literal("process")], {
	description: "OS isolation tier (default: seatbelt on macOS, locked to 192.168.50.176:8000)",
});
const WorkspaceEnum = Type.Union([Type.Literal("worktree"), Type.Literal("inherit")], {
	description: "Workspace isolation mode (default: worktree for writers, inherit for read-only scouts)",
});
const NetworkEnum = Type.Union([Type.Literal("inference-only"), Type.Literal("full"), Type.Literal("none")], {
	description: "Sandbox network egress policy (default: inference-only locked to local DeepSeek V4.1)",
});
const ThinkingEnum = Type.Union(
	[Type.Literal("off"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("max")],
	{ description: "DeepSeek V4.1 thinking level override" },
);

const TaskItemSchema = Type.Object({
	agent: Type.String({
		description: "Agent profile name (scout, explorer, implementer, reviewer, verifier, or custom)",
	}),
	task: Type.String({ description: "Self-contained task brief with objective, scope, and expected output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory override" })),
	model: Type.Optional(Type.String({ description: "Model ID override (default: deepseek-v4.1-flash)" })),
	provider: Type.Optional(Type.String({ description: "Provider ID override (default: deepseek-local)" })),
	thinkingLevel: Type.Optional(ThinkingEnum),
	isolation: Type.Optional(IsolationEnum),
	workspaceMode: Type.Optional(WorkspaceEnum),
	networkPolicy: Type.Optional(NetworkEnum),
	maxTurns: Type.Optional(Type.Number({ description: "Maximum turns for this worker (default 24)" })),
});

const SubagentParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("single"),
			Type.Literal("parallel"),
			Type.Literal("chain"),
			Type.Literal("spawn"),
			Type.Literal("message"),
			Type.Literal("wait"),
			Type.Literal("stop"),
			Type.Literal("list"),
			Type.Literal("diff"),
			Type.Literal("merge"),
		],
		{
			description:
				"Operation: foreground (single | parallel | chain) or persistent background (spawn | message | wait | stop | list | diff | merge)",
		},
	),
	agent: Type.Optional(Type.String({ description: "Profile name for single/spawn" })),
	task: Type.Optional(Type.String({ description: "Task prompt for single/spawn" })),
	tasks: Type.Optional(Type.Array(TaskItemSchema, { description: "Task array for parallel mode (max 6)" })),
	steps: Type.Optional(
		Type.Array(TaskItemSchema, {
			description: "Sequential steps for chain mode (use {previous} placeholder in task)",
		}),
	),
	workerId: Type.Optional(Type.String({ description: "Worker ID for message/stop/diff/merge" })),
	workerIds: Type.Optional(Type.Array(Type.String(), { description: "Worker IDs for wait" })),
	message: Type.Optional(Type.String({ description: "Message text for action=message" })),
	delivery: Type.Optional(
		Type.Union([Type.Literal("steer"), Type.Literal("followUp")], {
			description: "Delivery mode for action=message (default: followUp)",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory override" })),
	model: Type.Optional(Type.String({ description: "Model ID override" })),
	provider: Type.Optional(Type.String({ description: "Provider ID override" })),
	thinkingLevel: Type.Optional(ThinkingEnum),
	isolation: Type.Optional(IsolationEnum),
	workspaceMode: Type.Optional(WorkspaceEnum),
	networkPolicy: Type.Optional(NetworkEnum),
	maxTurns: Type.Optional(Type.Number({ description: "Hard turn limit for this worker" })),
	cleanupWorktree: Type.Optional(Type.Boolean({ description: "Remove git worktree when stopping (default: false)" })),
	includeProjectAgents: Type.Optional(
		Type.Boolean({ description: "Allow project-local .pi/agents profiles (requires project trust)" }),
	),
});

interface SubagentToolDetails {
	action: string;
	results?: WorkerRunResult[];
	workerId?: string;
}

const MAX_OUTPUT_CHARS = 36_000;

function truncateOutput(text: string): string {
	if (text.length <= MAX_OUTPUT_CHARS) return text;
	return `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n[Output truncated: ${text.length - MAX_OUTPUT_CHARS} chars omitted]`;
}

function formatResultBlock(res: WorkerRunResult): string {
	const header = [
		`### ${res.profileName} (${res.workerId}) — ${res.status.toUpperCase()}`,
		`[${res.isolation}/${res.workspaceMode} | ${formatWorkerMetrics(res.usage, `${res.provider}/${res.modelId}:${res.thinkingLevel}`)}]`,
		res.worktreeBranch ? `Branch: ${res.worktreeBranch} (${res.worktreePath})` : undefined,
	]
		.filter(Boolean)
		.join("\n");
	const body = res.status === "completed" ? res.output || "(no output)" : res.error || res.stderr || "(failed)";
	return `${header}\n\n${truncateOutput(body)}`;
}

function toWorkerRequest(
	item: {
		agent: string;
		task: string;
		cwd?: string;
		model?: string;
		provider?: string;
		thinkingLevel?: "off" | "low" | "medium" | "high" | "max";
		isolation?: IsolationTier;
		workspaceMode?: WorkspaceMode;
		networkPolicy?: NetworkPolicy;
		maxTurns?: number;
	},
	includeProjectAgents?: boolean,
): RunWorkerRequest {
	return {
		agent: item.agent,
		task: item.task,
		cwd: item.cwd,
		model: item.model,
		provider: item.provider,
		thinkingLevel: item.thinkingLevel,
		isolation: item.isolation,
		workspaceMode: item.workspaceMode,
		networkPolicy: item.networkPolicy,
		includeProjectAgents,
		budget: item.maxTurns ? { maxTurns: item.maxTurns } : undefined,
	};
}

export function registerSubagentTools(pi: ExtensionAPI, manager: SubagentManager): void {
	const subagentTool: ToolDefinition<typeof SubagentParams, SubagentToolDetails> = {
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate tasks to strongly isolated OS-process Pi subagents (Seatbelt/Docker/worktree, DeepSeek V4.1). Supports single, parallel, chain, and persistent background workers (spawn, message, wait, stop, list, diff, merge).",
		promptSnippet:
			"PREFERRED for multi-file recon/audits (4+ files): delegate to parallel isolated `scout`/`explorer` subagents to save parent context instead of reading/grepping many files directly.",
		promptGuidelines: [
			"Use `scout` (read-only, thinking=off) for ultra-fast multi-file reconnaissance before editing; trust verified `file:line` citations returned by scouts without re-checking via bash.",
			"Use `parallel` for independent read/audit partitions or disjoint worktree tasks (keep N<=4 on the local DeepSeek V4.1 box).",
			"Use `reviewer` (fresh-context, read-only) when asked to thoroughly review/harden security-sensitive code.",
			"For sequential single-file edits, work directly instead of paying subagent overhead.",
			"When a writer subagent runs in `worktree` mode, inspect its changes with `action: 'diff'` and merge with `action: 'merge'` after verifying.",
		],
		parameters: SubagentParams,
		execute: async (_toolCallId, params, signal, onUpdate, ctx) => {
			switch (params.action) {
				case "list": {
					const workers = manager.listWorkers();
					if (workers.length === 0) {
						return {
							content: [{ type: "text", text: "No subagents spawned in this session." }],
							details: { action: "list" },
						};
					}
					const lines = workers.map((w) => {
						const metrics = formatWorkerMetrics(
							w.lastResult?.usage ?? w.worker.metrics,
							`${w.provider}/${w.modelId}:${w.thinkingLevel}`,
						);
						const wt = w.workspace.branchName ? ` branch=${w.workspace.branchName}` : "";
						return `- ${w.workerId} (${w.profileName}) [${w.status}] ${w.isolation}/${w.workspace.mode}${wt} | ${metrics}`;
					});
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { action: "list" },
					};
				}

				case "single": {
					if (!params.agent || !params.task) {
						throw new Error("action='single' requires `agent` and `task`");
					}
					const req = toWorkerRequest(
						{
							agent: params.agent,
							task: params.task,
							cwd: params.cwd,
							model: params.model,
							provider: params.provider,
							thinkingLevel: params.thinkingLevel,
							isolation: params.isolation,
							workspaceMode: params.workspaceMode,
							networkPolicy: params.networkPolicy,
							maxTurns: params.maxTurns,
						},
						params.includeProjectAgents,
					);
					req.onEvent = (ev) => {
						if (ev.kind === "tool_start") {
							onUpdate?.({
								content: [{ type: "text", text: `[${ev.workerId}] running ${ev.toolName}...` }],
								details: { action: "single", workerId: ev.workerId },
							});
						}
					};
					const res = await manager.runSingle(req, ctx, signal);
					return {
						content: [{ type: "text", text: formatResultBlock(res) }],
						details: { action: "single", results: [res], workerId: res.workerId },
					};
				}

				case "parallel": {
					if (!params.tasks || params.tasks.length === 0) {
						throw new Error("action='parallel' requires a non-empty `tasks` array");
					}
					if (params.tasks.length > 6) {
						throw new Error("Parallel subagent batch is capped at 6 tasks to protect local GB10 KV memory");
					}
					const reqs = params.tasks.map((item) => toWorkerRequest(item, params.includeProjectAgents));
					const results = await manager.runParallel(reqs, ctx, signal);
					const succeeded = results.filter((r) => r.status === "completed").length;
					const summary = `Parallel batch complete: ${succeeded}/${results.length} succeeded.\n\n${results.map(formatResultBlock).join("\n\n---\n\n")}`;
					return {
						content: [{ type: "text", text: summary }],
						details: { action: "parallel", results },
					};
				}

				case "chain": {
					if (!params.steps || params.steps.length === 0) {
						throw new Error("action='chain' requires a non-empty `steps` array");
					}
					const reqs = params.steps.map((item) => toWorkerRequest(item, params.includeProjectAgents));
					const results = await manager.runChain(reqs, ctx, signal);
					const summary = results
						.map((res, idx) => `## Step ${idx + 1}\n${formatResultBlock(res)}`)
						.join("\n\n---\n\n");
					return {
						content: [{ type: "text", text: summary }],
						details: { action: "chain", results },
					};
				}

				case "spawn": {
					if (!params.agent || !params.task) {
						throw new Error("action='spawn' requires `agent` and `task`");
					}
					const req = toWorkerRequest(
						{
							agent: params.agent,
							task: params.task,
							cwd: params.cwd,
							model: params.model,
							provider: params.provider,
							thinkingLevel: params.thinkingLevel,
							isolation: params.isolation,
							workspaceMode: params.workspaceMode,
							networkPolicy: params.networkPolicy,
							maxTurns: params.maxTurns,
						},
						params.includeProjectAgents,
					);
					const record = await manager.spawnBackground(req, ctx);
					const wt = record.workspace.branchName ? ` in worktree branch \`${record.workspace.branchName}\`` : "";
					return {
						content: [
							{
								type: "text",
								text: `Spawned background worker \`${record.workerId}\` (${record.profileName}, ${record.isolation}/${record.workspace.mode}${wt}). You will receive a follow-up message automatically when it settles.`,
							},
						],
						details: { action: "spawn", workerId: record.workerId },
					};
				}

				case "message": {
					if (!params.workerId || !params.message) {
						throw new Error("action='message' requires `workerId` and `message`");
					}
					const delivery = params.delivery ?? "followUp";
					await manager.messageWorker(params.workerId, params.message, delivery);
					return {
						content: [
							{
								type: "text",
								text: `Delivered ${delivery} message to worker \`${params.workerId}\`.`,
							},
						],
						details: { action: "message", workerId: params.workerId },
					};
				}

				case "wait": {
					const ids = params.workerIds ?? (params.workerId ? [params.workerId] : []);
					if (ids.length === 0) {
						throw new Error("action='wait' requires `workerId` or `workerIds`");
					}
					const results = await manager.waitForWorkers(ids, signal);
					return {
						content: [{ type: "text", text: results.map(formatResultBlock).join("\n\n---\n\n") }],
						details: { action: "wait", results },
					};
				}

				case "stop": {
					if (!params.workerId) {
						throw new Error("action='stop' requires `workerId`");
					}
					await manager.stopWorker(params.workerId, {
						cleanupWorktree: params.cleanupWorktree === true,
					});
					return {
						content: [{ type: "text", text: `Stopped worker \`${params.workerId}\`.` }],
						details: { action: "stop", workerId: params.workerId },
					};
				}

				case "diff": {
					if (!params.workerId) {
						throw new Error("action='diff' requires `workerId`");
					}
					const diff = await manager.diffWorktree(params.workerId);
					const text = [
						`Worktree branch: ${diff.branchName} (base ${diff.baseCommit.slice(0, 8)}, uncommitted=${diff.uncommittedCount})`,
						`Changed files (${diff.changedFiles.length}): ${diff.changedFiles.join(", ") || "none"}`,
						diff.stat ? `\n${diff.stat}` : "",
						diff.patch ? `\n\`\`\`diff\n${truncateOutput(diff.patch)}\n\`\`\`` : "",
					].join("\n");
					return {
						content: [{ type: "text", text }],
						details: { action: "diff", workerId: params.workerId },
					};
				}

				case "merge": {
					if (!params.workerId) {
						throw new Error("action='merge' requires `workerId`");
					}
					const merged = await manager.mergeWorktree(params.workerId);
					if (merged.kind === "merged") {
						return {
							content: [
								{
									type: "text",
									text: `Merged \`${merged.branchName}\` into current branch (${merged.fastForward ? "fast-forward" : "merge commit"} ${merged.commitHash.slice(0, 8)}).`,
								},
							],
							details: { action: "merge", workerId: params.workerId },
						};
					}
					if (merged.kind === "noop") {
						return {
							content: [
								{ type: "text", text: `Nothing to merge from \`${merged.branchName}\`: ${merged.reason}` },
							],
							details: { action: "merge", workerId: params.workerId },
						};
					}
					return {
						content: [
							{
								type: "text",
								text: `Merge conflict on \`${merged.branchName}\` (merge aborted cleanly). Conflicting files: ${merged.conflictingFiles.join(", ") || "unknown"}\n${merged.message}`,
							},
						],
						details: { action: "merge", workerId: params.workerId },
					};
				}
			}
		},
		renderCall: (args, theme) => {
			const header = theme.fg("toolTitle", theme.bold(`subagent:${args.action}`));
			const detail =
				args.action === "parallel"
					? `${args.tasks?.length ?? 0} tasks`
					: args.action === "chain"
						? `${args.steps?.length ?? 0} steps`
						: args.agent
							? `${args.agent}${args.isolation ? ` [${args.isolation}]` : ""}`
							: (args.workerId ?? "");
			return new Text(`${header} ${theme.fg("accent", detail)}`, 0, 0);
		},
		renderResult: (result, { expanded }, theme) => {
			const details = result.details;
			if (!details?.results || details.results.length === 0) {
				const first = result.content[0];
				const text = first?.type === "text" ? first.text : "(no output)";
				return new Text(theme.fg("toolOutput", text.slice(0, expanded ? 4000 : 300)), 0, 0);
			}
			const container = new Container();
			const mdTheme = getMarkdownTheme();
			for (const res of details.results) {
				const icon =
					res.status === "completed"
						? theme.fg("success", "✓")
						: res.status === "aborted"
							? theme.fg("warning", "■")
							: theme.fg("error", "✗");
				const metrics = formatWorkerMetrics(res.usage, `${res.modelId}:${res.thinkingLevel}`);
				container.addChild(
					new Text(
						`${icon} ${theme.fg("accent", res.profileName)} ${theme.fg("dim", `(${res.workerId}, ${res.isolation}/${res.workspaceMode})`)} ${theme.fg("muted", metrics)}`,
						0,
						0,
					),
				);
				if (expanded) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(res.output || res.error || "(no output)", 0, 0, mdTheme));
					container.addChild(new Spacer(1));
				} else if (res.output) {
					const preview = res.output.split("\n")[0]?.slice(0, 120) ?? "";
					container.addChild(new Text(`  ${theme.fg("toolOutput", preview)}`, 0, 0));
				}
			}
			return container;
		},
	};

	const profilesTool: ToolDefinition<ReturnType<typeof Type.Object>, { count: number }> = {
		name: "agent_profiles",
		label: "Agent Profiles",
		description: "List available isolated subagent profiles (built-in, user, and trusted project profiles).",
		parameters: Type.Object({
			includeProject: Type.Optional(Type.Boolean({ description: "Include project .pi/agents if trusted" })),
		}),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const includeProject = Boolean(
				(params as { includeProject?: boolean }).includeProject && ctx.isProjectTrusted(),
			);
			const { profiles } = discoverAgentProfiles({ cwd: ctx.cwd, includeProject });
			const lines = profiles.map(
				(p) =>
					`- **${p.name}** (${p.source}, ${p.readOnly ? "read-only" : "writer"}, thinking=${p.thinkingLevel ?? "default"}, ws=${p.workspaceMode ?? "inherit"}): ${p.description} [tools: ${p.tools.join(", ")}]`,
			);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: profiles.length },
			};
		},
	};

	pi.registerTool(subagentTool);
	pi.registerTool(profilesTool);
}
