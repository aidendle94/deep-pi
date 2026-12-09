/**
 * Groups multiple tool calls emitted in the same assistant turn into a single Claude Code-style
 * collapsible block. A single tool call renders directly without group chrome; 2+ tool calls show
 * a live parallel tree while running and collapse to one summary line once complete (click or
 * `Ctrl+O` to expand; failed calls always stay visible).
 */

import { basename } from "node:path";
import { Box, Container, MouseRegion, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { formatPathRelativeToCwdOrAbsolute } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";
import type { ToolExecutionComponent, ToolExecutionSummaryInfo } from "./tool-execution.ts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function formatDurationShort(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.floor((ms % 60_000) / 1000);
	return `${mins}m ${secs}s`;
}

function extractTargetPath(info: ToolExecutionSummaryInfo): string | undefined {
	const args = asRecord(info.args);
	if (!args) return undefined;
	const raw = asString(args.file_path) ?? asString(args.path);
	return raw ? formatPathRelativeToCwdOrAbsolute(raw, info.cwd) : undefined;
}

function countTrimmedLines(text: string): number {
	let end = text.length;
	while (end > 0) {
		const c = text.charCodeAt(end - 1);
		if (c === 10 || c === 13 || c === 32 || c === 9) end--;
		else break;
	}
	if (end === 0) return 0;
	let lines = 1;
	for (let i = 0; i < end; i++) {
		if (text.charCodeAt(i) === 10) lines++;
	}
	return lines;
}

function countDiffChanges(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	let pos = 0;
	const len = diff.length;
	while (pos < len) {
		const ch = diff.charCodeAt(pos);
		if (ch === 43) added++;
		else if (ch === 45) removed++;
		const next = diff.indexOf("\n", pos);
		if (next === -1) break;
		pos = next + 1;
	}
	return { added, removed };
}

function formatChildDetail(info: ToolExecutionSummaryInfo): string {
	const args = asRecord(info.args);
	const path = extractTargetPath(info);

	switch (info.toolName) {
		case "read":
			return path ?? "(file)";
		case "write": {
			const content = typeof args?.content === "string" ? args.content : undefined;
			const lineCount = content ? countTrimmedLines(content) : 0;
			const stat =
				lineCount > 0
					? theme.fg(
							"muted",
							` · ${info.argsComplete ? "" : "writing "}${lineCount} ${lineCount === 1 ? "line" : "lines"}`,
						)
					: "";
			return `${path ?? "(file)"}${stat}`;
		}
		case "edit": {
			const details = asRecord(info.details);
			const diff = typeof details?.diff === "string" ? details.diff : undefined;
			if (!diff) return path ?? "(file)";
			const { added, removed } = countDiffChanges(diff);
			const parts: string[] = [];
			if (added > 0) parts.push(theme.fg("success", `+${added}`));
			if (removed > 0) parts.push(theme.fg("error", `-${removed}`));
			return parts.length > 0 ? `${path ?? "(file)"} ${parts.join(" ")}` : (path ?? "(file)");
		}
		case "bash":
		case "powershell": {
			const cmd = asString(args?.command);
			const shortCmd = cmd
				? cmd.includes("\n") || cmd.length > 72
					? `${cmd.split("\n")[0].slice(0, 69)}…`
					: cmd
				: "...";
			const dur = formatDurationShort(info.durationMs);
			return dur ? `${shortCmd} ${theme.fg("dim", `· ${dur}`)}` : shortCmd;
		}
		case "grep": {
			const pattern = asString(args?.pattern);
			const target = path ?? ".";
			return pattern ? `/${pattern}/ in ${target}` : target;
		}
		case "find": {
			const pattern = asString(args?.pattern);
			const target = path ?? ".";
			return pattern ? `${pattern} in ${target}` : target;
		}
		case "ls":
			return path ?? ".";
		case "bg_task": {
			const action = asString(args?.action) ?? "";
			const label = asString(args?.label) ?? asString(args?.taskId) ?? asString(args?.command)?.slice(0, 48) ?? "";
			return label ? `${action} ${label}` : action;
		}
		case "subagent": {
			const action = asString(args?.action) ?? "";
			const agent = asString(args?.agent);
			return agent ? `${action} (${agent})` : action;
		}
		case "codemode": {
			const code = typeof args?.code === "string" ? args.code : "";
			const lines = code ? countTrimmedLines(code) : 0;
			return lines > 0 ? `${lines} ${lines === 1 ? "line" : "lines"}` : "script";
		}
		default: {
			if (path) return path;
			const action = asString(args?.action);
			return action ?? "";
		}
	}
}

function summarizeVerb(toolName: string, count: number, infos: readonly ToolExecutionSummaryInfo[]): string {
	switch (toolName) {
		case "read":
			return count === 1 ? "Read 1 file" : `Read ${count} files`;
		case "write":
			return count === 1 ? "Wrote 1 file" : `Wrote ${count} files`;
		case "edit":
			return count === 1 ? "Edited 1 file" : `Edited ${count} files`;
		case "bash":
		case "powershell":
			return count === 1 ? "Ran 1 command" : `Ran ${count} commands`;
		case "grep":
			return count === 1 ? "Searched 1 pattern" : `Searched ${count} patterns`;
		case "find":
			return count === 1 ? "Searched 1 path" : `Searched ${count} paths`;
		case "ls":
			return count === 1 ? "Listed 1 directory" : `Listed ${count} directories`;
		case "bg_task": {
			const allStart = infos.every((i) => asString(asRecord(i.args)?.action) === "start");
			const verb = allStart ? "Started" : "Managed";
			return count === 1 ? `${verb} 1 background task` : `${verb} ${count} background tasks`;
		}
		case "subagent":
			return count === 1 ? "Ran 1 subagent" : `Ran ${count} subagents`;
		case "codemode":
			return count === 1 ? "Ran 1 script" : `Ran ${count} scripts`;
		default:
			return count === 1 ? `Ran ${toolName}` : `Ran ${count} ${toolName}`;
	}
}

function formatGroupSummaryPhrase(infos: readonly ToolExecutionSummaryInfo[]): string {
	const groups = new Map<string, ToolExecutionSummaryInfo[]>();
	for (const info of infos) {
		const bucket = groups.get(info.toolName);
		if (bucket) bucket.push(info);
		else groups.set(info.toolName, [info]);
	}

	const clauses: string[] = [];
	let first = true;
	for (const [toolName, bucket] of groups.entries()) {
		const phrase = summarizeVerb(toolName, bucket.length, bucket);
		clauses.push(first ? phrase : phrase.charAt(0).toLowerCase() + phrase.slice(1));
		first = false;
	}

	let summary = clauses.join(", ");

	// When the batch is homogeneous file operations (read/write/edit), list up to 3 basenames like Claude Code.
	if (groups.size === 1) {
		const onlyTool = infos[0]?.toolName;
		if (onlyTool === "read" || onlyTool === "write" || onlyTool === "edit") {
			const names = infos
				.map((info) => extractTargetPath(info))
				.filter((p): p is string => Boolean(p))
				.map((p) => basename(p));
			if (names.length > 0) {
				const shown = names.slice(0, 3);
				const extra = names.length - shown.length;
				const list = extra > 0 ? `${shown.join(", ")}, +${extra} more` : shown.join(", ");
				summary += ` (${list})`;
			}
		}
	}

	return summary;
}

/**
 * Container for a single assistant turn's tool calls.
 * Renders a lone tool call directly, and groups 2+ calls into a collapsible Claude Code-style block.
 */
export class ToolGroupComponent extends Container {
	private readonly tools: ToolExecutionComponent[] = [];
	private readonly ui: TUI;
	private outputPad: number;
	private expanded = false;
	private dirty = true;

	constructor(ui: TUI, outputPad = 1) {
		super();
		this.ui = ui;
		this.outputPad = outputPad;
	}

	addTool(tool: ToolExecutionComponent): void {
		tool.setOnStateChange(() => {
			// Defer rebuild until the next render() frame so high-frequency streaming deltas coalesce.
			this.dirty = true;
		});
		this.tools.push(tool);
		this.syncChildPresentation();
		this.dirty = true;
	}

	getToolCount(): number {
		return this.tools.length;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded && !this.dirty) return;
		this.expanded = expanded;
		this.syncChildPresentation();
		this.rebuild();
		this.ui.requestRender();
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		for (const tool of this.tools) {
			tool.setOutputPad(padding);
		}
		this.rebuild();
	}

	setShowImages(show: boolean): void {
		for (const tool of this.tools) {
			tool.setShowImages(show);
		}
		this.rebuild();
	}

	setImageWidthCells(width: number): void {
		for (const tool of this.tools) {
			tool.setImageWidthCells(width);
		}
		this.rebuild();
	}

	override invalidate(): void {
		this.rebuild();
		super.invalidate();
	}

	override render(width: number): readonly string[] {
		if (this.dirty) {
			this.rebuild();
		}
		return super.render(width);
	}

	private syncChildPresentation(): void {
		const isGrouped = this.tools.length >= 2;
		for (const tool of this.tools) {
			tool.setTopSpacer(!isGrouped);
			tool.setExpanded(this.expanded);
		}
	}

	private rebuild(): void {
		this.dirty = false;
		this.clear();

		if (this.tools.length === 0) return;

		// Single tool call: pass through directly with zero group chrome.
		if (this.tools.length === 1) {
			const only = this.tools[0]!;
			only.setTopSpacer(true);
			this.addChild(only);
			return;
		}

		const infos = this.tools.map((t) => t.getSummaryInfo());
		const completedCount = infos.filter((i) => i.hasResult && !i.isPartial).length;
		const errorCount = infos.filter((i) => i.isError).length;
		const isRunning = completedCount < infos.length;

		let maxDurationMs: number | undefined;
		for (const info of infos) {
			if (info.durationMs !== undefined) {
				maxDurationMs = maxDurationMs === undefined ? info.durationMs : Math.max(maxDurationMs, info.durationMs);
			}
		}

		const bgFn = isRunning
			? (text: string) => theme.bg("toolPendingBg", text)
			: errorCount > 0
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		this.addChild(new Spacer(1));

		const showTree = this.expanded || isRunning || errorCount > 0;
		const chevron = theme.fg("muted", showTree ? "▾ " : "▸ ");
		const statusGlyph = isRunning
			? theme.fg("warning", "● ")
			: errorCount > 0
				? theme.fg("error", "✗ ")
				: theme.fg("success", "✓ ");

		const summaryPhrase = formatGroupSummaryPhrase(infos);
		let headerText = chevron + statusGlyph;
		if (isRunning) {
			headerText +=
				theme.fg("toolTitle", theme.bold(`Running ${infos.length} tools`)) +
				theme.fg("muted", ` (${completedCount}/${infos.length} done)`);
		} else if (errorCount > 0) {
			headerText += theme.fg("toolTitle", theme.bold(summaryPhrase)) + theme.fg("error", ` · ${errorCount} failed`);
		} else {
			headerText += theme.fg("toolTitle", theme.bold(summaryPhrase));
		}

		if (!isRunning && maxDurationMs !== undefined) {
			headerText += theme.fg("dim", ` · ${formatDurationShort(maxDurationMs)}`);
		}
		if (!this.expanded) {
			headerText += ` ${theme.fg("dim", "(")}${keyHint("app.tools.expand", "to expand")}${theme.fg("dim", ")")}`;
		}

		const headerBox = new Box(this.outputPad, 0, bgFn);
		const headerRegion = new MouseRegion(new Text(headerText, 0, 0), (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
		headerBox.addChild(headerRegion);

		if (this.expanded) {
			this.addChild(headerBox);
			for (const tool of this.tools) {
				tool.setTopSpacer(false);
				tool.setExpanded(true);
				this.addChild(tool);
			}
			return;
		}

		if (!isRunning && errorCount === 0) {
			// Completed cleanly & collapsed: single crisp summary line.
			this.addChild(headerBox);
			return;
		}

		// Live running tree or error-highlighting tree.
		for (let i = 0; i < this.tools.length; i++) {
			const info = infos[i]!;
			const branch = i === this.tools.length - 1 ? "└ " : "├ ";
			const icon = info.isError
				? theme.fg("error", "✗ ")
				: info.hasResult && !info.isPartial
					? theme.fg("success", "✓ ")
					: theme.fg("warning", "… ");
			const detail = formatChildDetail(info);
			const line =
				`  ${theme.fg("dim", branch)}${icon}${theme.fg("toolTitle", info.toolName)}` +
				(detail ? ` ${theme.fg("toolOutput", detail)}` : "");
			headerBox.addChild(new Text(line, 0, 0));
		}
		this.addChild(headerBox);

		// Surface any failed child in full below the tree so errors are never hidden.
		if (errorCount > 0) {
			for (let i = 0; i < this.tools.length; i++) {
				if (infos[i]?.isError) {
					const failedTool = this.tools[i]!;
					failedTool.setTopSpacer(false);
					this.addChild(failedTool);
				}
			}
		}
	}
}
