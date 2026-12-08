import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { renderMermaidTerminal } from "../src/extensions/swarm/graph-render.ts";
import type { SwarmOrchestrator } from "../src/extensions/swarm/orchestrator.ts";
import { SwarmSubstrate } from "../src/extensions/swarm/substrate.ts";
import { buildCoordinationGraph } from "../src/extensions/swarm/telemetry.ts";
import { SwarmDashboardOverlay, SwarmLiveWidget } from "../src/extensions/swarm/ui.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

function stripAnsi(text: string): string {
	return text.replace(/\u001b\[[0-9;]*m/g, "");
}

describe("swarm and subagent rich TUI components", () => {
	const tempDirs: string[] = [];
	const substrates: SwarmSubstrate[] = [];

	afterEach(() => {
		for (const s of substrates.splice(0)) s.close();
		for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("renders coordination graph to Unicode box-drawing art with lovely-mermaid", () => {
		initTheme("dark", false);
		const dir = mkdtempSync(join(tmpdir(), "pi-ui-graph-"));
		tempDirs.push(dir);
		const substrate = new SwarmSubstrate({
			runId: "ui01",
			dbPath: join(dir, "board.sqlite"),
			artifactsDir: join(dir, "artifacts"),
		});
		substrates.push(substrate);

		const p1 = substrate.publishPost({
			authorAlias: "worker-a",
			kind: "finding",
			title: "Auth lock trace",
			body: "Found race condition in auth-storage.ts",
		});
		substrate.publishPost({
			authorAlias: "worker-b",
			kind: "review",
			title: "Confirmed fix",
			body: "Verified lock ordering",
			refs: [p1.id],
		});
		substrate.recordVerification({
			targetType: "post",
			targetId: p1.id,
			tier: "oracle",
			command: "vitest auth.test.ts",
			exitCode: 0,
			passed: true,
			summary: "All tests passed",
			verifierAlias: "coordinator",
		});

		const graph = buildCoordinationGraph(substrate);
		const rendered = renderMermaidTerminal(graph.mermaid, { maxWidth: 120, theme });
		expect(rendered.rendered).toBe(true);
		const plain = rendered.lines.map(stripAnsi).join("\n");
		expect(plain).toContain("SQLite FTS5 Blackboard");
		expect(plain).toContain("┌");
		expect(plain).toContain("─");
	});

	test("renders SwarmLiveWidget and SwarmDashboardOverlay cleanly across all 4 tabs", () => {
		initTheme("dark", false);
		const dir = mkdtempSync(join(tmpdir(), "pi-ui-dash-"));
		tempDirs.push(dir);
		const substrate = new SwarmSubstrate({
			runId: "ui02",
			dbPath: join(dir, "board.sqlite"),
			artifactsDir: join(dir, "artifacts"),
		});
		substrates.push(substrate);

		substrate.proposeState({
			key: "goal",
			schemaId: "swarm.goal",
			value: {
				objective: "Refactor auth & verify tests",
				acceptanceCriteria: ["Tests pass", "Zero regressions"],
				effortTier: "small",
				maxConcurrentWorkers: 3,
				status: "active",
			},
			expectedVersion: 0,
			actorAlias: "coordinator",
			actorRole: "coordinator",
			reason: "init",
		});
		substrate.proposeState({
			key: "task:auth-fix",
			schemaId: "swarm.task",
			value: {
				id: "auth-fix",
				title: "Fix token refresh race",
				ownerAlias: "worker-a",
				status: "in_progress",
				boundaries: ["src/auth.ts"],
				artifactPaths: [],
				oracleCommand: "npm test",
				verificationIds: [],
			},
			expectedVersion: 0,
			actorAlias: "coordinator",
			actorRole: "coordinator",
			reason: "assign",
		});
		substrate.publishPost({
			authorAlias: "worker-a",
			kind: "finding",
			title: "Root cause identified",
			body: "Lock acquisition order inverted in refresh()",
		});

		const fakeOrchestrator = {
			currentRun: {
				runId: "ui02",
				substrate,
				workers: new Map(),
			},
			subagents: {
				scheduler: { active: 1, capacity: 3, queued: 0 },
				aggregateMetrics: () => ({
					input: 2000,
					output: 800,
					cacheRead: 14000,
					cacheWrite: 0,
					reasoningTokens: 200,
					totalTokens: 16800,
					cost: 0,
					contextTokens: 16000,
					turns: 3,
					elapsedMs: 12000,
				}),
				onChange: () => () => {},
			},
			onChange: () => () => {},
			exportGraph: () => buildCoordinationGraph(substrate),
		} as unknown as SwarmOrchestrator;

		const fakeTui = { requestRender: () => {} } as unknown as TUI;
		const widget = new SwarmLiveWidget(fakeTui, theme, fakeOrchestrator);
		const widgetLines = widget.render(100).map(stripAnsi);
		widget.dispose();
		expect(widgetLines.join("\n")).toContain("Swarm ui02");
		expect(widgetLines.join("\n")).toContain("auth-fix");
		expect(widgetLines.join("\n")).toContain("88% APC");

		const keybindings = new KeybindingsManager({});
		const overlay = new SwarmDashboardOverlay(fakeTui, theme, keybindings, fakeOrchestrator, "roster", () => {});

		const rosterPlain = overlay.render(100).map(stripAnsi).join("\n");
		expect(rosterPlain).toContain("[Roster]");

		// Switch through Tasks -> Board -> Graph using Tab key
		overlay.handleInput("\t");
		const tasksPlain = overlay.render(100).map(stripAnsi).join("\n");
		expect(tasksPlain).toContain("[Tasks]");
		expect(tasksPlain).toContain("task:auth-fix");

		overlay.handleInput("\t");
		const boardPlain = overlay.render(100).map(stripAnsi).join("\n");
		expect(boardPlain).toContain("[Board]");
		expect(boardPlain).toContain("P001");
		expect(boardPlain).toContain("Root cause identified");

		overlay.handleInput("\t");
		const graphPlain = overlay.render(100).map(stripAnsi).join("\n");
		expect(graphPlain).toContain("[Graph]");
		expect(graphPlain).toContain("MAST Diagnostics");

		// Escape closes and clears timer cleanly
		overlay.handleInput("\u001b");
	});
});
