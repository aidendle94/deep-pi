/**
 * Rich themed TUI components for `builtin:subagent`:
 * - Bordered live status widget above editor with animated spinner, GB10 slot bar, KV-context meter, and APC cache-hit %
 * - Interactive `/subagents` overlay with arrow navigation, live tool/output inspector, and worker actions
 */

import { type Component, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../core/extensions/types.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { DEFAULT_SOFT_CONTEXT_CAP, formatCompactTokens } from "./budget.ts";
import type { ManagedWorkerRecord, SubagentManager } from "./manager.ts";
import { cacheHitRatio, type IsolationTier, type WorkerStatus } from "./types.ts";

const WIDGET_ID = "pi-subagents";
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function isWorkerLive(status: WorkerStatus): boolean {
	return status === "queued" || status === "starting" || status === "running";
}

export function renderProgressBar(ratio: number, width: number, theme: Theme, warnRatio = 0.75): string {
	const clamped = Math.max(0, Math.min(1, ratio));
	const filled = Math.round(clamped * width);
	const empty = Math.max(0, width - filled);
	const color = clamped >= 0.9 ? "error" : clamped >= warnRatio ? "warning" : "accent";
	return theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(empty));
}

export function renderStatusGlyph(status: WorkerStatus, frameIdx: number, theme: Theme): string {
	switch (status) {
		case "queued":
			return theme.fg("muted", "○");
		case "starting":
		case "running":
			return theme.fg("accent", SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length] ?? "⠋");
		case "idle":
			return theme.fg("dim", "◦");
		case "completed":
			return theme.fg("success", "✓");
		case "aborted":
			return theme.fg("warning", "■");
		case "failed":
			return theme.fg("error", "✗");
	}
}

export function formatIsolationBadge(tier: IsolationTier, workspaceMode: "worktree" | "inherit", theme: Theme): string {
	const short = tier === "seatbelt" ? "sb" : tier === "docker" ? "dk" : "ps";
	const ws = workspaceMode === "worktree" ? "wt" : "in";
	return theme.fg("dim", `[${short}/${ws}]`);
}

export function formatLiveWorkerRow(
	record: ManagedWorkerRecord,
	frameIdx: number,
	theme: Theme,
	width: number,
	prefix = "  ",
): string {
	const metrics = record.lastResult?.usage ?? record.worker.metrics;
	const glyph = renderStatusGlyph(record.status, frameIdx, theme);
	const badge = formatIsolationBadge(record.isolation, record.workspace.mode, theme);
	const name = theme.fg("text", record.workerId);
	const tool = record.lastTool && isWorkerLive(record.status) ? theme.fg("accent", ` → ${record.lastTool}`) : "";
	const ctxRatio = metrics.contextTokens / DEFAULT_SOFT_CONTEXT_CAP;
	const ctxBar =
		metrics.contextTokens > 0 ? ` ctx ${renderProgressBar(ctxRatio, 6, theme)} ${Math.round(ctxRatio * 100)}%` : "";
	const hitPct = Math.round(cacheHitRatio(metrics) * 100);
	const hitText = metrics.input + metrics.cacheRead > 0 ? ` ${theme.fg("success", `${hitPct}%hit`)}` : "";
	const tps =
		metrics.elapsedMs > 500 && metrics.output > 0
			? ` ${theme.fg("muted", `${Math.round((metrics.output / metrics.elapsedMs) * 1000)}tok/s`)}`
			: "";
	const turns = metrics.turns > 0 ? ` ${theme.fg("dim", `${metrics.turns}t`)}` : "";
	const statusTag = !isWorkerLive(record.status) ? ` ${theme.fg("muted", `[${record.status}]`)}` : "";
	const line = `${prefix}${glyph} ${badge} ${name}${statusTag}${tool}${turns}${ctxBar}${hitText}${tps}`;
	return truncateToWidth(line, Math.max(10, width));
}

/** Bordered animated widget showing live isolated workers and GB10 slot/KV utilization. */
export class SubagentLiveWidget implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly manager: SubagentManager;
	private readonly topBorder: DynamicBorder;
	private readonly bottomBorder: DynamicBorder;
	private frameIdx = 0;
	private readonly timer: ReturnType<typeof setInterval>;

	constructor(tui: TUI, theme: Theme, manager: SubagentManager) {
		this.tui = tui;
		this.theme = theme;
		this.manager = manager;
		this.topBorder = new DynamicBorder((text) => theme.fg("borderMuted", text));
		this.bottomBorder = new DynamicBorder((text) => theme.fg("borderMuted", text));
		this.timer = setInterval(() => {
			this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
			this.tui.requestRender();
		}, 120);
	}

	invalidate(): void {
		this.topBorder.invalidate();
		this.bottomBorder.invalidate();
	}

	dispose(): void {
		clearInterval(this.timer);
	}

	render(width: number): string[] {
		const live = this.manager.listWorkers().filter((w) => isWorkerLive(w.status));
		if (live.length === 0) return [];

		const theme = this.theme;
		const agg = this.manager.aggregateMetrics();
		const active = this.manager.scheduler.active;
		const cap = this.manager.scheduler.capacity;
		const queued = this.manager.scheduler.queued;
		const slotBar = renderProgressBar(active / Math.max(1, cap), Math.min(6, cap), theme, 0.9);
		const hitPct = Math.round(cacheHitRatio(agg) * 100);
		const tps = agg.elapsedMs > 500 && agg.output > 0 ? Math.round((agg.output / agg.elapsedMs) * 1000) : 0;

		const spinner = theme.fg("accent", SPINNER_FRAMES[this.frameIdx % SPINNER_FRAMES.length] ?? "⠋");
		const headerParts = [
			` ${spinner} ${theme.fg("accent", theme.bold("Workers"))}`,
			`${slotBar} ${theme.fg("text", `${active}/${cap}`)}`,
			queued > 0 ? theme.fg("warning", `queued:${queued}`) : undefined,
			agg.input + agg.cacheRead > 0 ? theme.fg("success", `${hitPct}% APC`) : undefined,
			tps > 0 ? theme.fg("muted", `${tps}tok/s`) : undefined,
			agg.totalTokens > 0 ? theme.fg("dim", `${formatCompactTokens(agg.totalTokens)} tok`) : undefined,
		].filter((p): p is string => Boolean(p));

		const rows = [
			...this.topBorder.render(width),
			truncateToWidth(headerParts.join(theme.fg("dim", " · ")), Math.max(10, width)),
			...live.slice(0, 6).map((w) => formatLiveWorkerRow(w, this.frameIdx, theme, width, "   ")),
		];
		if (live.length > 6) {
			rows.push(
				truncateToWidth(theme.fg("dim", `   … +${live.length - 6} more (open /subagents)`), Math.max(10, width)),
			);
		}
		rows.push(...this.bottomBorder.render(width));
		return rows;
	}
}

type InspectorResult = { kind: "close" } | { kind: "select"; workerId: string };

/** Interactive keyboard-navigable `/subagents` inspector overlay. */
export class SubagentInspectorOverlay implements Component {
	readonly capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly manager: SubagentManager;
	private readonly onDone: (result: InspectorResult) => void;
	private readonly topBorder: DynamicBorder;
	private readonly bottomBorder: DynamicBorder;
	private readonly unsub: () => void;
	private readonly timer: ReturnType<typeof setInterval>;
	private selectedIndex = 0;
	private frameIdx = 0;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		manager: SubagentManager,
		onDone: (result: InspectorResult) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.manager = manager;
		this.onDone = onDone;
		this.topBorder = new DynamicBorder((text) => theme.fg("accent", text));
		this.bottomBorder = new DynamicBorder((text) => theme.fg("accent", text));
		this.unsub = manager.onChange(() => this.tui.requestRender());
		this.timer = setInterval(() => {
			this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
			this.tui.requestRender();
		}, 150);
	}

	private close(result: InspectorResult): void {
		clearInterval(this.timer);
		this.unsub();
		this.onDone(result);
	}

	invalidate(): void {
		this.topBorder.invalidate();
		this.bottomBorder.invalidate();
	}

	handleInput(data: string): void {
		const workers = this.manager.listWorkers();
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.close({ kind: "close" });
			return;
		}
		if (this.keybindings.matches(data, "tui.select.up")) {
			if (workers.length > 0) {
				this.selectedIndex = this.selectedIndex === 0 ? workers.length - 1 : this.selectedIndex - 1;
				this.tui.requestRender();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			if (workers.length > 0) {
				this.selectedIndex = this.selectedIndex >= workers.length - 1 ? 0 : this.selectedIndex + 1;
				this.tui.requestRender();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			const selected = workers[this.selectedIndex];
			if (selected) {
				this.close({ kind: "select", workerId: selected.workerId });
			} else {
				this.close({ kind: "close" });
			}
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const workers = this.manager.listWorkers();
		if (this.selectedIndex >= workers.length) {
			this.selectedIndex = Math.max(0, workers.length - 1);
		}

		const lines: string[] = [
			...this.topBorder.render(width),
			truncateToWidth(
				` ${theme.fg("accent", theme.bold("Isolated Subagents"))}  ${theme.fg("muted", `slots ${this.manager.scheduler.active}/${this.manager.scheduler.capacity} · total ${workers.length}`)}`,
				Math.max(10, width),
			),
			"",
		];

		if (workers.length === 0) {
			lines.push(theme.fg("muted", "  No isolated subagents have run in this session."));
		} else {
			const maxVisible = 8;
			const start = Math.max(0, Math.min(this.selectedIndex - 3, workers.length - maxVisible));
			const end = Math.min(workers.length, start + maxVisible);
			for (let idx = start; idx < end; idx++) {
				const w = workers[idx];
				if (!w) continue;
				const pointer = idx === this.selectedIndex ? theme.fg("accent", "▸ ") : "  ";
				lines.push(formatLiveWorkerRow(w, this.frameIdx, theme, width, pointer));
			}

			const selected = workers[this.selectedIndex];
			if (selected) {
				const m = selected.lastResult?.usage ?? selected.worker.metrics;
				const divider = theme.fg("borderMuted", `  ${"─".repeat(Math.max(8, width - 4))}`);
				lines.push("", divider);
				lines.push(
					truncateToWidth(
						`  ${theme.fg("accent", theme.bold(selected.workerId))} ${theme.fg("dim", `(${selected.profileName})`)} · ${selected.provider}/${selected.modelId}:${selected.thinkingLevel}`,
						Math.max(10, width),
					),
				);
				lines.push(
					truncateToWidth(
						`  Isolation: ${selected.isolation} · Workspace: ${selected.workspace.mode}${selected.workspace.branchName ? ` (${selected.workspace.branchName})` : ""}`,
						Math.max(10, width),
					),
				);
				const hitPct = Math.round(cacheHitRatio(m) * 100);
				lines.push(
					truncateToWidth(
						`  Usage: ${m.turns} turns · in:${formatCompactTokens(m.input + m.cacheRead)} (${hitPct}% APC) · out:${formatCompactTokens(m.output)} · ctx:${formatCompactTokens(m.contextTokens)}/${formatCompactTokens(DEFAULT_SOFT_CONTEXT_CAP)}`,
						Math.max(10, width),
					),
				);

				const calls = selected.worker.recordedToolCalls.slice(-4);
				if (calls.length > 0) {
					lines.push(
						truncateToWidth(
							`  Recent tools: ${calls.map((c) => `${c.isError ? theme.fg("error", "✗") : theme.fg("success", "✓")}${c.name}`).join("  ")}`,
							Math.max(10, width),
						),
					);
				}

				const tail = (selected.lastResult?.output || selected.worker.lastOutput || selected.lastResult?.error || "")
					.trim()
					.split("\n")
					.slice(-4);
				if (tail.length > 0 && tail[0]) {
					lines.push(theme.fg("dim", "  Output tail:"));
					for (const row of tail) {
						lines.push(truncateToWidth(`    ${theme.fg("toolOutput", row)}`, Math.max(10, width)));
					}
				}
			}
		}

		const hint = [
			keyHint("tui.select.up", "navigate"),
			keyHint("tui.select.confirm", "actions"),
			keyHint("tui.select.cancel", "close"),
		].join(" · ");
		lines.push(
			"",
			truncateToWidth(` ${theme.fg("dim", hint)}`, Math.max(10, width)),
			...this.bottomBorder.render(width),
		);
		return lines;
	}
}

async function runWorkerActionMenu(
	workerId: string,
	manager: SubagentManager,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const worker = manager.getWorker(workerId);
	if (!worker) return;

	const options: string[] = [];
	if (isWorkerLive(worker.status) || worker.status === "idle") {
		options.push("Steer worker (interrupt after current tool)");
		options.push("Send follow-up message");
		options.push("Stop worker");
	}
	if (worker.workspace.mode === "worktree") {
		options.push("View worktree diff");
		options.push("Merge worktree into current branch");
	}
	options.push("Back");

	const choice = await ctx.ui.select(`Worker ${worker.workerId} (${worker.status})`, options);
	if (!choice || choice === "Back") return;

	if (choice.startsWith("Steer")) {
		const msg = await ctx.ui.input(`Steer ${worker.workerId}:`, "New instruction...");
		if (msg?.trim()) {
			await manager.messageWorker(worker.workerId, msg.trim(), "steer");
			ctx.ui.notify(`Sent steer to ${worker.workerId}.`, "info");
		}
		return;
	}
	if (choice.startsWith("Send follow-up")) {
		const msg = await ctx.ui.input(`Follow-up for ${worker.workerId}:`, "Next task...");
		if (msg?.trim()) {
			await manager.messageWorker(worker.workerId, msg.trim(), "followUp");
			ctx.ui.notify(`Queued follow-up for ${worker.workerId}.`, "info");
		}
		return;
	}
	if (choice === "Stop worker") {
		await manager.stopWorker(worker.workerId);
		ctx.ui.notify(`Stopped ${worker.workerId}.`, "info");
		return;
	}
	if (choice === "View worktree diff") {
		const diff = await manager.diffWorktree(worker.workerId);
		ctx.ui.notify(`Branch ${diff.branchName} (${diff.changedFiles.length} files)\n${diff.stat || "(clean)"}`, "info");
		return;
	}
	if (choice.startsWith("Merge worktree")) {
		const merged = await manager.mergeWorktree(worker.workerId);
		ctx.ui.notify(
			merged.kind === "merged"
				? `Merged ${merged.branchName} (${merged.commitHash.slice(0, 8)}).`
				: merged.kind === "noop"
					? `Nothing to merge from ${merged.branchName}.`
					: `Merge conflict on ${merged.branchName}: ${merged.conflictingFiles.join(", ")}`,
			merged.kind === "conflict" ? "error" : "info",
		);
	}
}

export function registerSubagentUi(pi: ExtensionAPI, manager: SubagentManager): void {
	let activeCtx: ExtensionContext | undefined;
	let widgetMounted = false;

	const refreshWidget = (): void => {
		const ctx = activeCtx;
		if (!ctx || !ctx.hasUI) return;
		const liveCount = manager.listWorkers().filter((w) => isWorkerLive(w.status)).length;
		if (liveCount === 0) {
			if (widgetMounted) {
				ctx.ui.setWidget(WIDGET_ID, undefined);
				widgetMounted = false;
			}
			ctx.ui.setStatus(WIDGET_ID, undefined);
			return;
		}
		if (!widgetMounted) {
			ctx.ui.setWidget(WIDGET_ID, (tui, theme) => new SubagentLiveWidget(tui, theme, manager));
			widgetMounted = true;
		}
		ctx.ui.setStatus(WIDGET_ID, `workers:${liveCount}/${manager.scheduler.capacity}`);
	};

	manager.onChange(refreshWidget);

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		widgetMounted = false;
		refreshWidget();
	});

	pi.registerCommand("subagents", {
		description: "Open interactive isolated subagents inspector (/subagents [stop <id> | stop-all])",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "stop-all") {
				await manager.shutdownAll();
				ctx.ui.notify("Stopped all active subagents.", "info");
				return;
			}
			if (parts[0] === "stop" && parts[1]) {
				await manager.stopWorker(parts[1]);
				ctx.ui.notify(`Stopped worker ${parts[1]}.`, "info");
				return;
			}

			if (ctx.mode !== "tui") {
				const workers = manager.listWorkers();
				if (workers.length === 0) {
					ctx.ui.notify("No subagents have run in this session.", "info");
					return;
				}
				ctx.ui.notify(
					workers
						.map((w) => `${w.workerId} (${w.profileName}) [${w.status}] ${w.isolation}/${w.workspace.mode}`)
						.join("\n"),
					"info",
				);
				return;
			}

			// Loop so returning from an action menu reopens the inspector smoothly.
			while (true) {
				const result = await ctx.ui.custom<InspectorResult>((tui, theme, keybindings, done) => {
					return new SubagentInspectorOverlay(tui, theme, keybindings, manager, done);
				});
				if (!result || result.kind === "close") break;
				await runWorkerActionMenu(result.workerId, manager, ctx);
			}
		},
	});
}
