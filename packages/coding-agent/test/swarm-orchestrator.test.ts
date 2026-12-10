import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import type { ManagedWorkerRecord, RunWorkerRequest, SubagentManager } from "../src/extensions/subagent/manager.ts";
import { createEmptyUsageMetrics, type WorkerRunResult } from "../src/extensions/subagent/types.ts";
import { SwarmOrchestrator, type SwarmSpawnWorkerSpec } from "../src/extensions/swarm/orchestrator.ts";
import { SwarmSubstrate } from "../src/extensions/swarm/substrate.ts";
import { analyzeMastHeuristics, buildCoordinationGraph } from "../src/extensions/swarm/telemetry.ts";
import { runOracleVerification } from "../src/extensions/swarm/verifier.ts";

describe("swarm verifier, coordination graph, and MAST diagnostics", () => {
	const tempDirs: string[] = [];
	const substrates: SwarmSubstrate[] = [];

	const makeTempDir = (prefix: string): string => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const s of substrates.splice(0)) s.close();
		for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("Tier 1 oracle verification captures passing and failing shell commands with disk logs", async () => {
		const dir = makeTempDir("pi-ver-");
		const substrate = new SwarmSubstrate({
			runId: "ver01",
			dbPath: join(dir, "board.sqlite"),
			artifactsDir: join(dir, "artifacts"),
		});
		substrates.push(substrate);

		writeFileSync(join(dir, "check.txt"), "ok\n", "utf-8");

		const post = substrate.publishPost({
			authorAlias: "worker-a",
			kind: "finding",
			title: "Implemented check.txt",
			body: "Created check.txt",
		});

		const passRec = await runOracleVerification({
			substrate,
			cwd: dir,
			command: "test -f check.txt && grep -q ok check.txt",
			targetType: "post",
			targetId: post.id,
		});
		expect(passRec.passed).toBe(true);
		expect(passRec.exitCode).toBe(0);
		expect(passRec.evidencePath).toBeDefined();
		expect(substrate.visitPost(post.id)?.verified).toBe("oracle_passed");

		const failRec = await runOracleVerification({
			substrate,
			cwd: dir,
			command: "grep -q missing check.txt",
			targetType: "post",
			targetId: post.id,
		});
		expect(failRec.passed).toBe(false);
		expect(failRec.exitCode).not.toBe(0);
		expect(substrate.visitPost(post.id)?.verified).toBe("oracle_failed");
	});

	test("builds Mermaid coordination graph and flags MAST failure heuristics", () => {
		const dir = makeTempDir("pi-mast-");
		const substrate = new SwarmSubstrate({
			runId: "mast01",
			dbPath: join(dir, "board.sqlite"),
			artifactsDir: join(dir, "artifacts"),
		});
		substrates.push(substrate);

		// Simulate FM-1.3 step repetition + missing provenance refs + missing verification.
		for (let i = 0; i < 5; i++) {
			substrate.publishPost({
				authorAlias: "worker-a",
				kind: "finding",
				title: "Repeated analysis step",
				body: `Iteration ${i}`,
			});
		}

		const diagnostics = analyzeMastHeuristics(substrate);
		const codes = diagnostics.map((d) => d.code);
		expect(codes).toContain("FM-1.3");
		expect(codes).toContain("FM-3.2");
		expect(codes).toContain("SUBSTRATE-REFS");

		// Add cross-worker citation and build Mermaid graph.
		substrate.publishPost({
			authorAlias: "worker-b",
			kind: "review",
			title: "Checked P001",
			body: "Verified findings",
			refs: ["P001"],
		});

		const graph = buildCoordinationGraph(substrate);
		expect(graph.runId).toBe("mast01");
		expect(graph.citationEdges).toHaveLength(1);
		expect(graph.citationEdges[0]?.fromAuthor).toBe("worker-b");
		expect(graph.citationEdges[0]?.toAuthor).toBe("worker-a");
		expect(graph.mermaid).toContain("flowchart LR");
		expect(graph.mermaid).toContain("worker_a");
		expect(graph.mermaid).toContain("worker_b");
		expect(graph.mermaid).toContain("cites x1");
	});
});

describe("swarm orchestrator worker lifecycle", () => {
	const tempDirs: string[] = [];
	const orchestrators: SwarmOrchestrator[] = [];

	afterEach(async () => {
		for (const o of orchestrators.splice(0)) await o.stopRun();
		for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	/** A manager whose workers never boot a process: they run until the test settles or stops them. */
	const makeFakeSubagents = () => {
		const records = new Map<string, ManagedWorkerRecord>();
		const stopped: string[] = [];
		const fake = {
			scheduler: { setMaxConcurrent: () => {}, active: 0, capacity: 4, queued: 0 },
			aggregateMetrics: () => createEmptyUsageMetrics(),
			spawnBackground: async (request: RunWorkerRequest) => {
				const workerId = `${request.agent}-${records.size + 1}`;
				// Only the fields the orchestrator reads; the real record also carries the worker process.
				const record = {
					workerId,
					profileName: request.agent,
					status: "running",
					isolation: "process",
					workspace: { mode: "inherit", cwd: request.cwd },
					provider: "deepseek-local",
					modelId: "deepseek-v4.1-flash",
					thinkingLevel: "off",
				} as ManagedWorkerRecord;
				records.set(workerId, record);
				return record;
			},
			waitForWorkers: (_ids: string[], signal?: AbortSignal) =>
				new Promise<WorkerRunResult[]>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("Wait aborted")), { once: true });
				}),
			stopWorker: async (workerId: string) => {
				stopped.push(workerId);
				const record = records.get(workerId);
				if (record) record.status = "aborted";
			},
		};
		// The orchestrator only calls the members faked above.
		return { records, stopped, subagents: fake as unknown as SubagentManager };
	};

	const startRun = async (subagents: SubagentManager) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-orch-"));
		tempDirs.push(dir);
		// The orchestrator reads `ctx.cwd` and calls `pi.sendMessage` only.
		const pi = { sendMessage: () => {} } as unknown as ExtensionAPI;
		const ctx = { cwd: dir } as ExtensionContext;
		const orchestrator = new SwarmOrchestrator(pi, subagents);
		orchestrators.push(orchestrator);
		await orchestrator.initRun(
			{
				objective: "exercise worker lifecycle",
				acceptanceCriteria: [],
				effortTier: "medium",
				decomposabilityRationale: "independent lenses on one artefact",
			},
			ctx,
		);
		return { orchestrator, ctx };
	};

	const specs = (prefix: string, count: number): SwarmSpawnWorkerSpec[] =>
		Array.from({ length: count }, (_, i) => ({
			taskId: `${prefix}-${i}`,
			title: `Task ${prefix}-${i}`,
			agent: "explorer",
			objective: "look",
			boundaries: [],
			expectedOutputs: [],
		}));

	test("aborting a waited spawn stops the workers it spawned", async () => {
		const { stopped, subagents } = makeFakeSubagents();
		const { orchestrator, ctx } = await startRun(subagents);
		const controller = new AbortController();

		const spawn = orchestrator.spawnWorkers(specs("a", 2), ctx, { wait: true, signal: controller.signal });
		await new Promise((r) => setTimeout(r, 10));
		expect(stopped).toEqual([]);
		controller.abort();

		await expect(spawn).rejects.toThrow("Wait aborted");
		expect(stopped).toEqual(["explorer-1", "explorer-2"]);
	});

	test("failed and aborted workers free their roster seats", async () => {
		const { records, subagents } = makeFakeSubagents();
		const { orchestrator, ctx } = await startRun(subagents);

		await orchestrator.spawnWorkers(specs("a", 4), ctx, { wait: false });
		await expect(orchestrator.spawnWorkers(specs("b", 4), ctx, { wait: false })).rejects.toThrow(
			"Swarm roster cap exceeded (active/spawned=4, requested=4, max=6)",
		);

		// All four died at boot: the coordinator can spawn a full replacement team.
		for (const record of records.values()) record.status = "failed";
		await orchestrator.spawnWorkers(specs("c", 4), ctx, { wait: false });

		await expect(orchestrator.spawnWorkers(specs("d", 3), ctx, { wait: false })).rejects.toThrow(
			"Swarm roster cap exceeded (active/spawned=4, requested=3, max=6)",
		);
	});
});
