/**
 * Rich themed TUI components for `builtin:swarm`:
 * - Bordered `SwarmLiveWidget` above editor (posts, verification badges, task pills, GB10 slots, APC hit %, live workers)
 * - Interactive 4-tab `/swarm` Dashboard Overlay (`Roster` | `Tasks` | `Board` | `Graph`)
 *   with `lovely-mermaid` rendered Unicode coordination diagrams and MAST diagnostics
 */

import { type Component, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../core/extensions/types.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { formatCompactTokens } from "../subagent/budget.ts";
import { cacheHitRatio } from "../subagent/types.ts";
import {
	formatIsolationBadge,
	isWorkerLive,
	renderProgressBar,
	renderStatusGlyph,
	SPINNER_FRAMES,
} from "../subagent/ui.ts";
import { renderMermaidTerminal } from "./graph-render.ts";
import type { SwarmOrchestrator } from "./orchestrator.ts";
import type { VerificationStatus } from "./types.ts";

const SWARM_WIDGET_ID = "pi-swarm";

export type SwarmTab = "roster" | "tasks" | "board" | "graph";
const SWARM_TABS: readonly SwarmTab[] = ["roster", "tasks", "board", "graph"];

function taskStatusPill(status: string, frameIdx: number, theme: Theme): string {
	switch (status) {
		case "verified":
			return theme.fg("success", "✓");
		case "needs_verify":
			return theme.fg("warning", "◎");
		case "in_progress":
			return theme.fg("accent", SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length] ?? "⠋");
		case "blocked":
			return theme.fg("error", "✗");
		default:
			return theme.fg("muted", "○");
	}
}

function verificationBadge(status: VerificationStatus, theme: Theme): string {
	switch (status) {
		case "accepted":
			return theme.fg("success", "✓accepted");
		case "oracle_passed":
			return theme.fg("success", "✓oracle");
		case "oracle_failed":
			return theme.fg("error", "✗failed");
		case "unverified":
			return theme.fg("dim", "·unverified");
	}
}

/** Bordered animated dashboard widget displayed above the editor while a swarm run is active. */
export class SwarmLiveWidget implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly orchestrator: SwarmOrchestrator;
	private readonly topBorder: DynamicBorder;
	private readonly bottomBorder: DynamicBorder;
	private frameIdx = 0;
	private readonly timer: ReturnType<typeof setInterval>;

	constructor(tui: TUI, theme: Theme, orchestrator: SwarmOrchestrator) {
		this.tui = tui;
		this.theme = theme;
		this.orchestrator = orchestrator;
		this.topBorder = new DynamicBorder((text) => theme.fg("accent", text));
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
		const run = this.orchestrator.currentRun;
		if (!run) return [];

		const theme = this.theme;
		const posts = run.substrate.listAllPosts().length;
		const verifications = run.substrate.listVerifications();
		const passedVer = verifications.filter((v) => v.passed).length;
		const tasks = run.substrate.getState().filter((s) => s.schemaId === "swarm.task");
		const agg = this.orchestrator.subagents.aggregateMetrics();
		const hitPct = Math.round(cacheHitRatio(agg) * 100);
		const tps = agg.elapsedMs > 500 && agg.output > 0 ? Math.round((agg.output / agg.elapsedMs) * 1000) : 0;
		const active = this.orchestrator.subagents.scheduler.active;
		const cap = this.orchestrator.subagents.scheduler.capacity;
		const slotBar = renderProgressBar(active / Math.max(1, cap), Math.min(6, cap), theme, 0.9);

		const verText =
			verifications.length > 0
				? passedVer === verifications.length
					? theme.fg("success", `ver:✓${passedVer}/${verifications.length}`)
					: theme.fg("warning", `ver:${passedVer}/${verifications.length}`)
				: theme.fg("dim", "ver:0");

		const headerParts = [
			` ${theme.fg("accent", "◆")} ${theme.fg("accent", theme.bold(`Swarm ${run.runId}`))}`,
			theme.fg("muted", `posts:${posts}`),
			verText,
			`${slotBar} ${theme.fg("text", `${active}/${cap}`)}`,
			agg.input + agg.cacheRead > 0 ? theme.fg("success", `${hitPct}% APC`) : undefined,
			tps > 0 ? theme.fg("muted", `${tps}tok/s`) : undefined,
		].filter((p): p is string => Boolean(p));

		const lines: string[] = [
			...this.topBorder.render(width),
			truncateToWidth(headerParts.join(theme.fg("dim", " · ")), Math.max(10, width)),
		];

		if (tasks.length > 0) {
			const pills = tasks
				.slice(0, 5)
				.map(
					(t) =>
						`${taskStatusPill(String(t.value.status), this.frameIdx, theme)} ${theme.fg("text", t.key.replace(/^task:/, ""))}`,
				)
				.join("  ");
			lines.push(truncateToWidth(`   ${theme.fg("dim", "Tasks:")} ${pills}`, Math.max(10, width)));
		}

		for (const h of Array.from(run.workers.values()).slice(0, 6)) {
			const rec = h.record;
			const m = rec.lastResult?.usage ?? rec.worker.metrics;
			const glyph = renderStatusGlyph(rec.status, this.frameIdx, theme);
			const badge = formatIsolationBadge(rec.isolation, rec.workspace.mode, theme);
			const tool = rec.lastTool && isWorkerLive(rec.status) ? theme.fg("accent", ` → ${rec.lastTool}`) : "";
			const hit = m.input + m.cacheRead > 0 ? theme.fg("success", ` ${Math.round(cacheHitRatio(m) * 100)}%hit`) : "";
			const out = m.output > 0 ? theme.fg("dim", ` ${formatCompactTokens(m.output)} out`) : "";
			const row = `   ${glyph} ${theme.fg("accent", h.alias)} ${theme.fg("muted", `(${h.profileName})`)} ${badge}${tool} ${theme.fg("dim", `${m.turns}t`)}${hit}${out}`;
			lines.push(truncateToWidth(row, Math.max(10, width)));
		}

		lines.push(...this.bottomBorder.render(width));
		return lines;
	}
}

type SwarmOverlayResult = { kind: "close" } | { kind: "worker_action"; workerId: string };

/** Interactive 4-tab `/swarm` Dashboard Overlay (Roster | Tasks | Board | Graph). */
export class SwarmDashboardOverlay implements Component {
	readonly capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly orchestrator: SwarmOrchestrator;
	private readonly onDone: (result: SwarmOverlayResult) => void;
	private readonly topBorder: DynamicBorder;
	private readonly bottomBorder: DynamicBorder;
	private readonly unsubSwarm: () => void;
	private readonly unsubSub: () => void;
	private readonly timer: ReturnType<typeof setInterval>;
	private activeTab: SwarmTab;
	private selectedIndex = 0;
	private graphScrollOffset = 0;
	private frameIdx = 0;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		orchestrator: SwarmOrchestrator,
		initialTab: SwarmTab,
		onDone: (result: SwarmOverlayResult) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.orchestrator = orchestrator;
		this.activeTab = initialTab;
		this.onDone = onDone;
		this.topBorder = new DynamicBorder((text) => theme.fg("accent", text));
		this.bottomBorder = new DynamicBorder((text) => theme.fg("accent", text));
		this.unsubSwarm = orchestrator.onChange(() => this.tui.requestRender());
		this.unsubSub = orchestrator.subagents.onChange(() => this.tui.requestRender());
		this.timer = setInterval(() => {
			this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
			this.tui.requestRender();
		}, 150);
	}

	private close(result: SwarmOverlayResult): void {
		clearInterval(this.timer);
		this.unsubSwarm();
		this.unsubSub();
		this.onDone(result);
	}

	invalidate(): void {
		this.topBorder.invalidate();
		this.bottomBorder.invalidate();
	}

	private switchTab(delta: number): void {
		const idx = SWARM_TABS.indexOf(this.activeTab);
		const next = (idx + delta + SWARM_TABS.length) % SWARM_TABS.length;
		this.activeTab = SWARM_TABS[next] ?? "roster";
		this.selectedIndex = 0;
		this.graphScrollOffset = 0;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.close({ kind: "close" });
			return;
		}
		if (this.keybindings.matches(data, "tui.input.tab") || this.keybindings.matches(data, "tui.editor.cursorRight")) {
			this.switchTab(1);
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.cursorLeft")) {
			this.switchTab(-1);
			return;
		}

		const run = this.orchestrator.currentRun;
		if (!run) return;

		if (this.activeTab === "graph") {
			if (this.keybindings.matches(data, "tui.select.up")) {
				this.graphScrollOffset = Math.max(0, this.graphScrollOffset - 1);
				this.tui.requestRender();
			} else if (this.keybindings.matches(data, "tui.select.down")) {
				this.graphScrollOffset += 1;
				this.tui.requestRender();
			}
			return;
		}

		const itemCount =
			this.activeTab === "roster"
				? run.workers.size
				: this.activeTab === "tasks"
					? run.substrate.getState().filter((s) => s.schemaId === "swarm.task").length
					: run.substrate.listAllPosts().length;

		if (this.keybindings.matches(data, "tui.select.up")) {
			if (itemCount > 0) {
				this.selectedIndex = this.selectedIndex === 0 ? itemCount - 1 : this.selectedIndex - 1;
				this.tui.requestRender();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			if (itemCount > 0) {
				this.selectedIndex = this.selectedIndex >= itemCount - 1 ? 0 : this.selectedIndex + 1;
				this.tui.requestRender();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm") && this.activeTab === "roster") {
			const worker = Array.from(run.workers.values())[this.selectedIndex];
			if (worker) {
				this.close({ kind: "worker_action", workerId: worker.workerId });
			}
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const run = this.orchestrator.currentRun;
		const safeWidth = Math.max(20, width);

		const tabBar = SWARM_TABS.map((tab) => {
			const label = tab[0]!.toUpperCase() + tab.slice(1);
			return tab === this.activeTab ? theme.fg("accent", theme.bold(`[${label}]`)) : theme.fg("muted", ` ${label} `);
		}).join("  ");

		const title = run
			? ` ${theme.fg("accent", "◆")} ${theme.fg("accent", theme.bold(`Swarm ${run.runId}`))}   ${tabBar}`
			: ` ${theme.fg("accent", "◆")} ${theme.fg("accent", theme.bold("Swarm Dashboard"))}   ${tabBar}`;

		const lines: string[] = [...this.topBorder.render(safeWidth), truncateToWidth(title, safeWidth), ""];

		if (!run) {
			lines.push(theme.fg("muted", "  No active swarm run. Start one with `/swarm <goal>` or `/swarm resume`."));
		} else if (this.activeTab === "roster") {
			this.renderRosterTab(lines, safeWidth);
		} else if (this.activeTab === "tasks") {
			this.renderTasksTab(lines, safeWidth);
		} else if (this.activeTab === "board") {
			this.renderBoardTab(lines, safeWidth);
		} else {
			this.renderGraphTab(lines, safeWidth);
		}

		const hintParts = [
			keyHint("tui.input.tab", "switch tab"),
			keyHint("tui.select.up", this.activeTab === "graph" ? "scroll" : "navigate"),
			...(this.activeTab === "roster" ? [keyHint("tui.select.confirm", "worker actions")] : []),
			keyHint("tui.select.cancel", "close"),
		];
		lines.push(
			"",
			truncateToWidth(` ${theme.fg("dim", hintParts.join(" · "))}`, safeWidth),
			...this.bottomBorder.render(safeWidth),
		);
		return lines;
	}

	private renderRosterTab(lines: string[], width: number): void {
		const theme = this.theme;
		const run = this.orchestrator.currentRun!;
		const workers = Array.from(run.workers.values());
		const agg = this.orchestrator.subagents.aggregateMetrics();
		const hitPct = Math.round(cacheHitRatio(agg) * 100);

		lines.push(
			truncateToWidth(
				`  ${theme.fg("muted", `GB10 slots ${this.orchestrator.subagents.scheduler.active}/${this.orchestrator.subagents.scheduler.capacity} · APC ${hitPct}% · ${formatCompactTokens(agg.totalTokens)} tok · FTS5=${run.substrate.fts5Enabled ? "on" : "fallback"}`)}`,
				width,
			),
			"",
		);

		if (workers.length === 0) {
			lines.push(theme.fg("muted", "  No workers spawned yet."));
			return;
		}
		if (this.selectedIndex >= workers.length) this.selectedIndex = workers.length - 1;

		for (let i = 0; i < workers.length; i++) {
			const h = workers[i]!;
			const rec = h.record;
			const m = rec.lastResult?.usage ?? rec.worker.metrics;
			const pointer = i === this.selectedIndex ? theme.fg("accent", "▸ ") : "  ";
			const glyph = renderStatusGlyph(rec.status, this.frameIdx, theme);
			const badge = formatIsolationBadge(rec.isolation, rec.workspace.mode, theme);
			const row = `${pointer}${glyph} ${theme.fg("accent", h.alias)} ${theme.fg("dim", `(${h.workerId})`)} ${badge} ${theme.fg("muted", h.taskKey)} ${theme.fg("dim", `${m.turns}t`)} ${theme.fg("success", `${Math.round(cacheHitRatio(m) * 100)}%hit`)}`;
			lines.push(truncateToWidth(row, width));
		}

		const selected = workers[this.selectedIndex];
		if (selected) {
			const rec = selected.record;
			const divider = theme.fg("borderMuted", `  ${"─".repeat(Math.max(8, width - 4))}`);
			lines.push("", divider);
			lines.push(
				truncateToWidth(
					`  ${theme.fg("accent", selected.alias)} · ${rec.profileName} · ${rec.provider}/${rec.modelId}:${rec.thinkingLevel}${rec.workspace.branchName ? ` · branch:${rec.workspace.branchName}` : ""}`,
					width,
				),
			);
			const calls = rec.worker.recordedToolCalls.slice(-5);
			if (calls.length > 0) {
				lines.push(
					truncateToWidth(
						`  Tools: ${calls.map((c) => `${c.isError ? theme.fg("error", "✗") : theme.fg("success", "✓")}${c.name}`).join("  ")}`,
						width,
					),
				);
			}
			const tail = (rec.lastResult?.output || rec.worker.lastOutput || rec.lastResult?.error || "")
				.trim()
				.split("\n")
				.slice(-4);
			if (tail.length > 0 && tail[0]) {
				lines.push(theme.fg("dim", "  Latest output:"));
				for (const line of tail) {
					lines.push(truncateToWidth(`    ${theme.fg("toolOutput", line)}`, width));
				}
			}
		}
	}

	private renderTasksTab(lines: string[], width: number): void {
		const theme = this.theme;
		const run = this.orchestrator.currentRun!;
		const entries = run.substrate.getState();
		const goal = entries.find((e) => e.schemaId === "swarm.goal");
		const tasks = entries.filter((e) => e.schemaId === "swarm.task");
		const decisions = entries.filter((e) => e.schemaId === "swarm.decision");

		if (goal) {
			lines.push(truncateToWidth(`  ${theme.fg("accent", "Goal:")} ${String(goal.value.objective ?? "")}`, width));
			const criteria = Array.isArray(goal.value.acceptanceCriteria)
				? (goal.value.acceptanceCriteria as string[])
				: [];
			for (const c of criteria.slice(0, 3)) {
				lines.push(truncateToWidth(`    ${theme.fg("dim", "•")} ${theme.fg("muted", c)}`, width));
			}
			lines.push("");
		}

		if (tasks.length === 0) {
			lines.push(theme.fg("muted", "  No typed tasks registered yet."));
		} else {
			if (this.selectedIndex >= tasks.length) this.selectedIndex = tasks.length - 1;
			for (let i = 0; i < tasks.length; i++) {
				const task = tasks[i]!;
				const v = task.value;
				const pointer = i === this.selectedIndex ? theme.fg("accent", "▸ ") : "  ";
				const pill = taskStatusPill(String(v.status), this.frameIdx, theme);
				const row = `${pointer}${pill} ${theme.fg("text", task.key)} ${theme.fg("dim", `v${task.version}`)} ${theme.fg("accent", String(v.ownerAlias || "unassigned"))} · ${String(v.title)}`;
				lines.push(truncateToWidth(row, width));
			}
			const selected = tasks[this.selectedIndex];
			if (selected) {
				const v = selected.value;
				const divider = theme.fg("borderMuted", `  ${"─".repeat(Math.max(8, width - 4))}`);
				lines.push("", divider);
				const bounds = Array.isArray(v.boundaries) ? (v.boundaries as string[]).join(", ") : "";
				lines.push(truncateToWidth(`  Status: ${String(v.status)} · Boundaries: ${bounds || "(none)"}`, width));
				if (typeof v.oracleCommand === "string" && v.oracleCommand) {
					lines.push(truncateToWidth(`  Oracle: ${theme.fg("accent", v.oracleCommand)}`, width));
				}
				const vers = Array.isArray(v.verificationIds) ? (v.verificationIds as string[]) : [];
				if (vers.length > 0) {
					lines.push(truncateToWidth(`  Verifications: ${theme.fg("success", vers.join(", "))}`, width));
				}
			}
		}

		if (decisions.length > 0) {
			lines.push(
				"",
				truncateToWidth(
					`  ${theme.fg("dim", `Decisions (${decisions.length}):`)} ${decisions.map((d) => d.key).join(", ")}`,
					width,
				),
			);
		}
	}

	private renderBoardTab(lines: string[], width: number): void {
		const theme = this.theme;
		const run = this.orchestrator.currentRun!;
		const posts = run.substrate.listAllPosts();

		if (posts.length === 0) {
			lines.push(theme.fg("muted", "  Blackboard is empty."));
			return;
		}
		if (this.selectedIndex >= posts.length) this.selectedIndex = posts.length - 1;

		const maxVisible = 6;
		const start = Math.max(0, Math.min(this.selectedIndex - 2, posts.length - maxVisible));
		const end = Math.min(posts.length, start + maxVisible);
		for (let i = start; i < end; i++) {
			const p = posts[i]!;
			const pointer = i === this.selectedIndex ? theme.fg("accent", "▸ ") : "  ";
			const cites = p.citations > 0 ? theme.fg("warning", `★${p.citations}`) : theme.fg("dim", "★0");
			const ver = verificationBadge(p.verified, theme);
			const row = `${pointer}${theme.fg("accent", p.id)} ${cites} ${ver} ${theme.fg("muted", p.authorAlias)} ${theme.fg("dim", `[${p.kind}]`)} ${p.title}`;
			lines.push(truncateToWidth(row, width));
		}

		const selected = posts[this.selectedIndex];
		if (selected) {
			const divider = theme.fg("borderMuted", `  ${"─".repeat(Math.max(8, width - 4))}`);
			lines.push("", divider);
			const refs = selected.refs.length > 0 ? ` refs:[${selected.refs.join(",")}]` : "";
			lines.push(
				truncateToWidth(
					`  ${theme.fg("accent", theme.bold(`${selected.id}: ${selected.title}`))} ${theme.fg("dim", `by ${selected.authorAlias}${refs}`)}`,
					width,
				),
			);
			for (const bodyLine of selected.body.split("\n").slice(0, 6)) {
				lines.push(truncateToWidth(`  ${theme.fg("toolOutput", bodyLine)}`, width));
			}
			if (selected.artifactRefs.length > 0) {
				lines.push(
					truncateToWidth(
						`  ${theme.fg("dim", "Artifacts:")} ${selected.artifactRefs.map((a) => `${a.path} (${a.bytes}B)`).join(", ")}`,
						width,
					),
				);
			}
		}
	}

	private renderGraphTab(lines: string[], width: number): void {
		const theme = this.theme;
		const graph = this.orchestrator.exportGraph();
		const rendered = renderMermaidTerminal(graph.mermaid, { maxWidth: Math.max(40, width - 4), theme });

		const maxRows = 14;
		const maxScroll = Math.max(0, rendered.lines.length - maxRows);
		if (this.graphScrollOffset > maxScroll) this.graphScrollOffset = maxScroll;

		if (rendered.warning) {
			lines.push(truncateToWidth(`  ${theme.fg("warning", rendered.warning)}`, width));
		}
		for (const row of rendered.lines.slice(this.graphScrollOffset, this.graphScrollOffset + maxRows)) {
			lines.push(truncateToWidth(`  ${row}`, width));
		}
		if (rendered.lines.length > maxRows) {
			lines.push(
				theme.fg(
					"dim",
					`  (rows ${this.graphScrollOffset + 1}-${Math.min(rendered.lines.length, this.graphScrollOffset + maxRows)} of ${rendered.lines.length})`,
				),
			);
		}

		lines.push("", `  ${theme.fg("accent", theme.bold("MAST Diagnostics"))}`);
		if (graph.diagnostics.length === 0) {
			lines.push(`  ${theme.fg("success", "✓ No MAST failure heuristics triggered.")}`);
		} else {
			for (const diag of graph.diagnostics.slice(0, 4)) {
				const color = diag.severity === "error" ? "error" : "warning";
				lines.push(truncateToWidth(`  ${theme.fg(color, `[${diag.code}] ${diag.title}:`)} ${diag.detail}`, width));
			}
		}
	}
}

async function runSwarmWorkerAction(
	workerId: string,
	orchestrator: SwarmOrchestrator,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const handle = orchestrator.currentRun?.workers.get(workerId);
	if (!handle) return;
	const options = [
		"Steer worker",
		...(handle.record.workspace.mode === "worktree" ? ["View worktree diff", "Merge worktree"] : []),
		"Stop worker",
		"Back",
	];
	const choice = await ctx.ui.select(`Swarm worker ${handle.alias} (${handle.workerId})`, options);
	if (!choice || choice === "Back") return;
	if (choice === "Steer worker") {
		const msg = await ctx.ui.input(`Steer ${handle.alias}:`, "New directive...");
		if (msg?.trim()) {
			await orchestrator.subagents.messageWorker(workerId, msg.trim(), "steer");
			ctx.ui.notify(`Steered ${handle.alias}.`, "info");
		}
		return;
	}
	if (choice === "View worktree diff") {
		const diff = await orchestrator.diffWorktree(workerId);
		ctx.ui.notify(`Branch ${diff.branchName} (${diff.changedFiles.length} files)\n${diff.stat || "(clean)"}`, "info");
		return;
	}
	if (choice === "Merge worktree") {
		const { merge } = await orchestrator.mergeWorktree(workerId);
		ctx.ui.notify(
			merge.kind === "merged"
				? `Merged ${merge.branchName} (${merge.commitHash.slice(0, 8)}).`
				: `Merge ${merge.kind}: ${merge.kind === "conflict" ? merge.message : merge.reason}`,
			merge.kind === "conflict" ? "error" : "info",
		);
		return;
	}
	if (choice === "Stop worker") {
		await orchestrator.subagents.stopWorker(workerId);
		ctx.ui.notify(`Stopped ${handle.alias}.`, "info");
	}
}

export function registerSwarmUi(pi: ExtensionAPI, orchestrator: SwarmOrchestrator): void {
	let activeCtx: ExtensionContext | undefined;
	let widgetMounted = false;

	const refreshWidget = (): void => {
		const ctx = activeCtx;
		if (!ctx || !ctx.hasUI) return;
		const run = orchestrator.currentRun;
		if (!run) {
			if (widgetMounted) {
				ctx.ui.setWidget(SWARM_WIDGET_ID, undefined);
				widgetMounted = false;
			}
			ctx.ui.setStatus(SWARM_WIDGET_ID, undefined);
			return;
		}
		if (!widgetMounted) {
			ctx.ui.setWidget(SWARM_WIDGET_ID, (tui, theme) => new SwarmLiveWidget(tui, theme, orchestrator));
			widgetMounted = true;
		}
		ctx.ui.setStatus(SWARM_WIDGET_ID, `swarm:${run.runId} (${run.workers.size}w)`);
	};

	orchestrator.onChange(refreshWidget);
	orchestrator.subagents.onChange(refreshWidget);

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		widgetMounted = false;
		refreshWidget();
	});

	const openOverlay = async (ctx: ExtensionCommandContext, initialTab: SwarmTab): Promise<void> => {
		while (true) {
			const res = await ctx.ui.custom<SwarmOverlayResult>((tui, theme, keybindings, done) => {
				return new SwarmDashboardOverlay(tui, theme, keybindings, orchestrator, initialTab, done);
			});
			if (!res || res.kind === "close") break;
			await runSwarmWorkerAction(res.workerId, orchestrator, ctx);
		}
	};

	pi.registerCommand("swarm", {
		description:
			"Coordinate or inspect a supervised blackboard swarm (/swarm <goal> | status | board | graph | list | resume <id> | stop)",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const trimmed = args.trim();
			const [sub, ...rest] = trimmed.split(/\s+/).filter(Boolean);

			if (!sub || sub === "status") {
				if (ctx.mode === "tui") {
					await openOverlay(ctx, "roster");
				} else {
					ctx.ui.notify(orchestrator.formatStatus(), "info");
				}
				return;
			}

			if (sub === "board" || sub === "tasks") {
				if (ctx.mode === "tui") {
					await openOverlay(ctx, sub);
				} else {
					ctx.ui.notify(orchestrator.formatStatus(), "info");
				}
				return;
			}

			if (sub === "graph") {
				if (!orchestrator.currentRun) {
					ctx.ui.notify("No active swarm run.", "warning");
					return;
				}
				if (ctx.mode === "tui") {
					await openOverlay(ctx, "graph");
				} else {
					const graph = orchestrator.exportGraph();
					const rendered = renderMermaidTerminal(graph.mermaid);
					const diag =
						graph.diagnostics.length > 0
							? graph.diagnostics.map((d) => `[${d.code}] ${d.title}: ${d.detail}`).join("\n")
							: "No MAST warnings.";
					ctx.ui.notify(
						`Coordination Graph (${graph.runId}):\n${rendered.lines.join("\n")}\n\nDiagnostics:\n${diag}`,
						"info",
					);
				}
				return;
			}

			if (sub === "list") {
				const runs = orchestrator.listPersistedRuns(ctx.cwd);
				ctx.ui.notify(
					runs.length > 0
						? `Persisted swarm runs:\n${runs.map((r) => `- ${r}`).join("\n")}`
						: "No persisted swarm runs found.",
					"info",
				);
				return;
			}

			if (sub === "stop") {
				const cleanup = rest.includes("--cleanup");
				await orchestrator.stopRun({ cleanupWorktrees: cleanup });
				ctx.ui.notify("Swarm stopped cleanly.", "info");
				return;
			}

			if (sub === "resume") {
				const targetId = rest[0] ?? orchestrator.listPersistedRuns(ctx.cwd).at(-1);
				if (!targetId) {
					ctx.ui.notify("No persisted swarm run found to resume.", "warning");
					return;
				}
				const resumed = await orchestrator.resumeRun(targetId, ctx);
				ctx.ui.notify(`Resumed swarm ${resumed.runId}.\n${resumed.stateOfPlay}`, "info");
				return;
			}

			// `/swarm <goal>` kicks off a coordinator turn with explicit decomposability & blackboard guidance.
			pi.sendUserMessage(
				[
					`Coordinate this task using the supervised blackboard swarm if it genuinely decomposes into independent parallel subtasks (otherwise explain why and solve it directly):`,
					"",
					trimmed,
					"",
					"Protocol:",
					"1. Assess decomposability first. If parallelizable, call `swarm_init` with clear acceptance criteria and shared repo context (for DeepSeek V4.1 KV prefix caching).",
					"2. Spawn 2–5 orthogonal isolated workers via `swarm_spawn` with explicit non-overlapping boundaries and Tier 1 oracle commands.",
					"3. When workers report done, verify with `swarm_verify` (Tier 1 shell oracle + Tier 2 fresh-context adversarial verifier) before calling `swarm_merge_worktree`.",
					"4. Synthesize by executable evidence, never averaging prose, and call `swarm_stop` once complete.",
				].join("\n"),
			);
		},
	});
}
