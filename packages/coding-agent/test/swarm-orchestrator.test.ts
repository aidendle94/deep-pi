import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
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
