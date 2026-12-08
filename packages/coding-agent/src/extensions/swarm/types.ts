/**
 * Shared types and wire protocol for Layer 3 (Supervised Blackboard Swarm).
 */

export type PostKind = "finding" | "hypothesis" | "decision" | "blocker" | "artifact" | "review";
export type VerificationStatus = "unverified" | "oracle_passed" | "oracle_failed" | "accepted";
export type SwarmRole = "coordinator" | "worker" | "verifier";
export type EffortTier = "small" | "medium" | "large";

export interface ArtifactRef {
	path: string;
	sha256: string;
	bytes: number;
	summary: string;
}

export interface PostRecord {
	id: string;
	runId: string;
	authorAlias: string;
	kind: PostKind;
	title: string;
	body: string;
	tags: string[];
	refs: string[];
	artifactRefs: ArtifactRef[];
	verified: VerificationStatus;
	citations: number;
	createdAt: number;
}

export interface RankedSearchHit {
	post: PostRecord;
	score: number;
	bm25Score: number;
	excerpt: string;
}

export interface StateEntry {
	key: string;
	schemaId: SwarmStateSchemaId;
	version: number;
	ownerRole: SwarmRole;
	value: Record<string, unknown>;
	updatedBy: string;
	updatedAt: number;
}

export type SwarmStateSchemaId = "swarm.goal" | "swarm.task" | "swarm.decision";

export interface StateMutationResult {
	kind: "committed" | "rejected";
	entry?: StateEntry;
	error?: string;
	currentVersion?: number;
}

export interface FileLeaseRecord {
	filePath: string;
	workerAlias: string;
	baseSha256: string;
	acquiredAt: number;
	expiresAt: number;
}

export type FileLeaseCheckResult =
	| { kind: "granted"; lease: FileLeaseRecord }
	| {
			kind: "conflict";
			reason: string;
			heldBy?: string;
			currentDiskSha256?: string;
			expectedSha256?: string;
	  };

export interface VerificationRecord {
	id: string;
	targetType: "post" | "state" | "worktree" | "run";
	targetId: string;
	tier: "oracle" | "objective";
	command?: string;
	exitCode?: number;
	passed: boolean;
	evidencePath?: string;
	summary: string;
	verifierAlias: string;
	createdAt: number;
}

export type CoordEventType =
	| "run_init"
	| "spawn"
	| "publish"
	| "search"
	| "visit"
	| "state_patch"
	| "state_rejected"
	| "lease_granted"
	| "lease_conflict"
	| "verify"
	| "wakeup"
	| "report_done"
	| "merge"
	| "abort";

export interface CoordEventRecord {
	id: number;
	ts: number;
	eventType: CoordEventType;
	actorAlias: string;
	targetAlias?: string;
	meta: Record<string, unknown>;
}

/** Authenticated JSONL IPC requests sent from isolated workers to the host Blackboard IPC server. */
export type SwarmIpcAction =
	| {
			op: "board_publish";
			kind: PostKind;
			title: string;
			body: string;
			tags?: string[];
			refs?: string[];
			artifactPaths?: string[];
	  }
	| { op: "board_search"; query: string; k?: number; kindFilter?: PostKind }
	| { op: "board_visit"; postId: string }
	| { op: "state_read"; key?: string }
	| {
			op: "state_propose";
			key: string;
			schemaId: SwarmStateSchemaId;
			value: Record<string, unknown>;
			expectedVersion: number;
			reason: string;
	  }
	| { op: "state_of_play" }
	| { op: "file_lease_acquire"; filePath: string; baseSha256?: string; ttlMs?: number }
	| { op: "file_lease_release"; filePath?: string }
	| { op: "report_done"; summary: string; evidenceRefs: string[]; artifactPaths?: string[] };

export interface SwarmIpcEnvelope {
	id: string;
	token: string;
	action: SwarmIpcAction;
}

export type SwarmIpcResponse = { id: string; ok: true; data: unknown } | { id: string; ok: false; error: string };
