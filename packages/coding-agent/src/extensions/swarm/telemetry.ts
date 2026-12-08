/**
 * Coordination graph telemetry exporter (JSON + Mermaid) and automated MAST failure-mode diagnostics.
 */

import type { SwarmSubstrate } from "./substrate.ts";

export interface MastDiagnosticFinding {
	code: string;
	severity: "warn" | "error";
	title: string;
	detail: string;
}

export interface CoordinationGraphExport {
	runId: string;
	nodes: Array<{ alias: string; posts: number; searches: number; statePatches: number; verifications: number }>;
	citationEdges: Array<{ from: string; to: string; fromAuthor: string; toAuthor: string }>;
	interactionEdges: Array<{ from: string; to: string; kind: string; count: number }>;
	diagnostics: MastDiagnosticFinding[];
	mermaid: string;
}

function sanitizeNodeId(alias: string): string {
	return alias.replace(/[^a-zA-Z0-9_]/g, "_");
}

/** Analyze coordination traces for common MAST failure modes (2503.13657). */
export function analyzeMastHeuristics(substrate: SwarmSubstrate): MastDiagnosticFinding[] {
	const findings: MastDiagnosticFinding[] = [];
	const events = substrate.listCoordEvents(1_000);
	const posts = substrate.listAllPosts();
	const states = substrate.getState();
	const verifications = substrate.listVerifications();

	// FM-1.3: Step/publish repetition — same author publishing >4 posts with near-identical titles.
	const titleCounts = new Map<string, number>();
	for (const post of posts) {
		const key = `${post.authorAlias}::${post.title.toLowerCase().trim()}`;
		titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
	}
	for (const [key, count] of titleCounts) {
		if (count >= 3) {
			findings.push({
				code: "FM-1.3",
				severity: "warn",
				title: "Step/publish repetition detected",
				detail: `${key} was published ${count} times (possible worker loop).`,
			});
		}
	}

	// FC2: Excessive lease conflicts or rejected state patches.
	const leaseConflicts = events.filter((e) => e.eventType === "lease_conflict").length;
	if (leaseConflicts >= 3) {
		findings.push({
			code: "FC2-LEASE",
			severity: "warn",
			title: "High file-lease contention",
			detail: `${leaseConflicts} write-time file lease conflicts occurred. Consider switching writers to isolated git worktrees or tightening file boundaries.`,
		});
	}

	const rejectedPatches = events.filter((e) => e.eventType === "state_rejected").length;
	if (rejectedPatches >= 3) {
		findings.push({
			code: "FC2-STATE",
			severity: "warn",
			title: "Repeated state write-contract rejections",
			detail: `${rejectedPatches} typed state mutations were rejected (schema, ownership, version, or oracle gate).`,
		});
	}

	// FM-3.2: Incomplete verification — tasks stuck in needs_verify or zero passing oracles when posts exist.
	const tasks = states.filter((s) => s.schemaId === "swarm.task");
	const unverifiedTasks = tasks.filter((t) => t.value.status === "needs_verify");
	if (unverifiedTasks.length > 0) {
		findings.push({
			code: "FM-3.2",
			severity: "warn",
			title: "Unverified tasks pending gate",
			detail: `${unverifiedTasks.length} task(s) are in 'needs_verify' without passing verification: ${unverifiedTasks.map((t) => t.key).join(", ")}.`,
		});
	}

	if (posts.length >= 4 && verifications.length === 0) {
		findings.push({
			code: "FM-3.2",
			severity: "error",
			title: "No executable oracle or objective verification recorded",
			detail: `${posts.length} board posts exist with 0 verification records. Run swarm_verify before accepting results.`,
		});
	}

	// Zero-citation dilution check (ScaleMAS): many posts with zero provenance edges.
	const totalRefs = posts.reduce((sum, p) => sum + p.refs.length, 0);
	if (posts.length >= 5 && totalRefs === 0) {
		findings.push({
			code: "SUBSTRATE-REFS",
			severity: "warn",
			title: "Missing provenance citations",
			detail: `${posts.length} posts published with 0 provenance refs. Cite prior post IDs to enable citation-boosted ranking.`,
		});
	}

	return findings;
}

/** Export the full coordination & provenance graph as structured JSON and a Mermaid diagram. */
export function buildCoordinationGraph(substrate: SwarmSubstrate): CoordinationGraphExport {
	const events = substrate.listCoordEvents(1_000);
	const posts = substrate.listAllPosts();
	const postById = new Map(posts.map((p) => [p.id, p]));

	const actorStats = new Map<
		string,
		{ alias: string; posts: number; searches: number; statePatches: number; verifications: number }
	>();
	const ensureActor = (alias: string) => {
		let entry = actorStats.get(alias);
		if (!entry) {
			entry = { alias, posts: 0, searches: 0, statePatches: 0, verifications: 0 };
			actorStats.set(alias, entry);
		}
		return entry;
	};

	const edgeCounts = new Map<string, { from: string; to: string; kind: string; count: number }>();
	const addEdge = (from: string, to: string, kind: string) => {
		const key = `${from}|${to}|${kind}`;
		const existing = edgeCounts.get(key);
		if (existing) existing.count += 1;
		else edgeCounts.set(key, { from, to, kind, count: 1 });
	};

	for (const ev of events) {
		const stats = ensureActor(ev.actorAlias);
		if (ev.eventType === "publish") stats.posts += 1;
		if (ev.eventType === "search") stats.searches += 1;
		if (ev.eventType === "state_patch") stats.statePatches += 1;
		if (ev.eventType === "verify") stats.verifications += 1;
		if (ev.targetAlias) {
			ensureActor(ev.targetAlias);
			addEdge(ev.actorAlias, ev.targetAlias, ev.eventType);
		}
	}

	const citationEdges: CoordinationGraphExport["citationEdges"] = [];
	for (const post of posts) {
		ensureActor(post.authorAlias);
		for (const targetId of post.refs) {
			const target = postById.get(targetId);
			if (!target) continue;
			citationEdges.push({
				from: post.id,
				to: target.id,
				fromAuthor: post.authorAlias,
				toAuthor: target.authorAlias,
			});
			if (post.authorAlias !== target.authorAlias) {
				addEdge(post.authorAlias, target.authorAlias, "cites");
			}
		}
	}

	const nodes = Array.from(actorStats.values());
	const interactionEdges = Array.from(edgeCounts.values());
	const diagnostics = analyzeMastHeuristics(substrate);

	const mermaidLines: string[] = ["flowchart LR"];
	for (const node of nodes) {
		const id = sanitizeNodeId(node.alias);
		mermaidLines.push(`  ${id}["${node.alias} (p:${node.posts} s:${node.searches} v:${node.verifications})"]`);
	}
	mermaidLines.push('  BOARD[("SQLite FTS5 Blackboard")]');
	for (const node of nodes) {
		const id = sanitizeNodeId(node.alias);
		if (node.posts > 0) mermaidLines.push(`  ${id} -->|publish x${node.posts}| BOARD`);
		if (node.searches > 0) mermaidLines.push(`  BOARD -.->|search x${node.searches}| ${id}`);
	}
	for (const edge of interactionEdges) {
		mermaidLines.push(`  ${sanitizeNodeId(edge.from)} -->|${edge.kind} x${edge.count}| ${sanitizeNodeId(edge.to)}`);
	}

	return {
		runId: substrate.runId,
		nodes,
		citationEdges,
		interactionEdges,
		diagnostics,
		mermaid: mermaidLines.join("\n"),
	};
}
