/**
 * Single-writer SQLite blackboard substrate (`node:sqlite` + FTS5 with pure-TS BM25 fallback).
 *
 * Implements substrate-centric coordination (ScaleMAS 2610.16120 + PatchBoard 2605.29313 + STORM 2605.20563):
 * - Append-only posts + provenance citation edges (`post_refs`)
 * - Bounded O(k) search ranked by `norm_bm25 * (1 + ln(1 + citations)) * verify_weight`
 * - Schema-validated typed state (`state_kv` + `state_history`) with optimistic concurrency & role contracts
 * - Write-time file leases (`file_leases`) with disk SHA-256 freshness validation
 * - Grounded verification records (`verifications`) and coordination graph telemetry (`coord_events`)
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rankDocumentsBm25 } from "./bm25-fallback.ts";
import { describeArtifactFile, redactSecrets, sha256File, spillBodyToArtifactIfLarge } from "./security.ts";
import { validateStateContract } from "./state-contracts.ts";
import type {
	ArtifactRef,
	CoordEventRecord,
	CoordEventType,
	FileLeaseCheckResult,
	PostKind,
	PostRecord,
	RankedSearchHit,
	StateEntry,
	StateMutationResult,
	SwarmRole,
	SwarmStateSchemaId,
	VerificationRecord,
	VerificationStatus,
} from "./types.ts";

const DEFAULT_SEARCH_K = 5;
const MAX_SEARCH_K = 10;
const DEFAULT_LEASE_TTL_MS = 120_000;

interface RawPostRow {
	id: string;
	run_id: string;
	author_alias: string;
	kind: string;
	title: string;
	body: string;
	tags: string;
	artifact_refs: string;
	verified: string;
	created_at: number;
	citations?: number;
}

interface RawStateRow {
	key: string;
	schema_id: string;
	version: number;
	owner_role: string;
	value_json: string;
	updated_by: string;
	updated_at: number;
}

interface RawLeaseRow {
	file_path: string;
	worker_alias: string;
	base_sha256: string;
	acquired_at: number;
	expires_at: number;
}

interface RawVerificationRow {
	id: string;
	target_type: string;
	target_id: string;
	tier: string;
	command: string | null;
	exit_code: number | null;
	passed: number;
	evidence_path: string | null;
	summary: string;
	verifier_alias: string;
	created_at: number;
}

interface RawCoordEventRow {
	id: number;
	ts: number;
	event_type: string;
	actor_alias: string;
	target_alias: string | null;
	meta_json: string;
}

function verificationWeight(status: VerificationStatus): number {
	switch (status) {
		case "accepted":
			return 1.5;
		case "oracle_passed":
			return 1.35;
		case "unverified":
			return 1.0;
		case "oracle_failed":
			return 0.4;
	}
}

/** Build a safe FTS5 MATCH expression from free-form user/agent text. */
function buildFtsQuery(raw: string): string {
	const tokens = raw
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter((token) => token.length >= 2)
		.slice(0, 12);
	if (tokens.length === 0) return "";
	return tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(" OR ");
}

function makeExcerpt(body: string, maxChars = 320): string {
	const compact = body.replace(/\s+/g, " ").trim();
	if (compact.length <= maxChars) return compact;
	return `${compact.slice(0, maxChars - 1)}…`;
}

export class SwarmSubstrate {
	readonly runId: string;
	readonly dbPath: string;
	readonly artifactsDir: string;
	readonly fts5Enabled: boolean;
	private readonly db: DatabaseSync;
	private postSeq = 0;
	private verifySeq = 0;

	constructor(options: { runId: string; dbPath: string; artifactsDir: string }) {
		this.runId = options.runId;
		this.dbPath = options.dbPath;
		this.artifactsDir = options.artifactsDir;

		if (options.dbPath !== ":memory:") {
			mkdirSync(dirname(resolve(options.dbPath)), { recursive: true });
		}
		mkdirSync(this.artifactsDir, { recursive: true });

		this.db = new DatabaseSync(options.dbPath);
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			PRAGMA busy_timeout = 5000;
			PRAGMA foreign_keys = ON;
		`);

		this.initSchema();
		this.fts5Enabled = this.initFts5();
		this.hydrateSequences();
	}

	private initSchema(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS posts (
				id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL,
				author_alias TEXT NOT NULL,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				body TEXT NOT NULL,
				tags TEXT NOT NULL DEFAULT '',
				artifact_refs TEXT NOT NULL DEFAULT '[]',
				verified TEXT NOT NULL DEFAULT 'unverified',
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS post_refs (
				from_post_id TEXT NOT NULL REFERENCES posts(id),
				to_post_id TEXT NOT NULL REFERENCES posts(id),
				PRIMARY KEY (from_post_id, to_post_id)
			);

			CREATE INDEX IF NOT EXISTS idx_post_refs_to ON post_refs(to_post_id);

			CREATE TABLE IF NOT EXISTS state_kv (
				key TEXT PRIMARY KEY,
				schema_id TEXT NOT NULL,
				version INTEGER NOT NULL DEFAULT 1,
				owner_role TEXT NOT NULL,
				value_json TEXT NOT NULL,
				updated_by TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS state_history (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				key TEXT NOT NULL,
				version INTEGER NOT NULL,
				value_json TEXT NOT NULL,
				actor_alias TEXT NOT NULL,
				reason TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS file_leases (
				file_path TEXT PRIMARY KEY,
				worker_alias TEXT NOT NULL,
				base_sha256 TEXT NOT NULL,
				acquired_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS verifications (
				id TEXT PRIMARY KEY,
				target_type TEXT NOT NULL,
				target_id TEXT NOT NULL,
				tier TEXT NOT NULL,
				command TEXT,
				exit_code INTEGER,
				passed INTEGER NOT NULL,
				evidence_path TEXT,
				summary TEXT NOT NULL,
				verifier_alias TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS coord_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts INTEGER NOT NULL,
				event_type TEXT NOT NULL,
				actor_alias TEXT NOT NULL,
				target_alias TEXT,
				meta_json TEXT NOT NULL
			);
		`);
	}

	private initFts5(): boolean {
		try {
			this.db.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
					post_id UNINDEXED,
					title,
					body,
					tags,
					tokenize = 'porter unicode61'
				);
			`);
			return true;
		} catch {
			return false;
		}
	}

	private hydrateSequences(): void {
		const postRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM posts").get() as { cnt: number };
		this.postSeq = Number(postRow?.cnt ?? 0);
		const verRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM verifications").get() as { cnt: number };
		this.verifySeq = Number(verRow?.cnt ?? 0);
	}

	close(): void {
		this.db.close();
	}

	/** Publish an append-only board post with secret redaction, large-payload artifact spill, and provenance edges. */
	publishPost(input: {
		authorAlias: string;
		kind: PostKind;
		title: string;
		body: string;
		tags?: string[];
		refs?: string[];
		artifactPaths?: string[];
	}): PostRecord {
		const id = `P${String(++this.postSeq).padStart(3, "0")}`;
		const now = Date.now();

		const redactedTitle = redactSecrets(input.title.trim()).text;
		const redactedBody = redactSecrets(input.body).text;
		const { body, spilledArtifact } = spillBodyToArtifactIfLarge({
			artifactsDir: this.artifactsDir,
			postId: id,
			title: redactedTitle,
			body: redactedBody,
		});

		const artifactRefs: ArtifactRef[] = [];
		if (spilledArtifact) {
			artifactRefs.push(spilledArtifact);
		}
		for (const rawPath of input.artifactPaths ?? []) {
			const described = describeArtifactFile(rawPath);
			if (described) artifactRefs.push(described);
		}

		const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
		const tagsJoined = tags.join(" ");

		const validRefs: string[] = [];
		const existsStmt = this.db.prepare("SELECT 1 FROM posts WHERE id = ?");
		for (const refId of Array.from(new Set(input.refs ?? []))) {
			if (refId === id) continue;
			if (existsStmt.get(refId)) {
				validRefs.push(refId);
			}
		}

		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db
				.prepare(
					`INSERT INTO posts (id, run_id, author_alias, kind, title, body, tags, artifact_refs, verified, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unverified', ?)`,
				)
				.run(
					id,
					this.runId,
					input.authorAlias,
					input.kind,
					redactedTitle,
					body,
					tagsJoined,
					JSON.stringify(artifactRefs),
					now,
				);

			if (this.fts5Enabled) {
				this.db
					.prepare("INSERT INTO posts_fts (post_id, title, body, tags) VALUES (?, ?, ?, ?)")
					.run(id, redactedTitle, body, tagsJoined);
			}

			const refStmt = this.db.prepare("INSERT OR IGNORE INTO post_refs (from_post_id, to_post_id) VALUES (?, ?)");
			for (const refId of validRefs) {
				refStmt.run(id, refId);
			}

			this.insertCoordEvent("publish", input.authorAlias, undefined, {
				postId: id,
				kind: input.kind,
				refs: validRefs,
				artifacts: artifactRefs.length,
			});
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}

		return {
			id,
			runId: this.runId,
			authorAlias: input.authorAlias,
			kind: input.kind,
			title: redactedTitle,
			body,
			tags,
			refs: validRefs,
			artifactRefs,
			verified: "unverified",
			citations: 0,
			createdAt: now,
		};
	}

	/**
	 * Bounded O(k) search ranked by `norm_bm25 * (1 + ln(1 + citations)) * verify_weight`.
	 * Uses SQLite FTS5 when compiled in, falling back transparently to pure-TS Okapi BM25.
	 */
	searchPosts(options: { query: string; k?: number; kindFilter?: PostKind; actorAlias?: string }): RankedSearchHit[] {
		const k = Math.max(1, Math.min(MAX_SEARCH_K, Math.floor(options.k ?? DEFAULT_SEARCH_K)));
		const candidateLimit = k * 4;
		const trimmed = options.query.trim();

		let candidates: Array<{ post: PostRecord; rawBm25: number }> = [];

		if (!trimmed) {
			// Empty query returns top-cited / most recent posts bounded to k.
			const rows = this.db
				.prepare(
					`SELECT p.*, (SELECT COUNT(*) FROM post_refs r WHERE r.to_post_id = p.id) AS citations
					 FROM posts p
					 ${options.kindFilter ? "WHERE p.kind = ?" : ""}
					 ORDER BY citations DESC, p.created_at DESC
					 LIMIT ?`,
				)
				.all(
					...(options.kindFilter ? [options.kindFilter, candidateLimit] : [candidateLimit]),
				) as unknown as RawPostRow[];
			candidates = rows.map((row) => ({ post: this.hydratePost(row), rawBm25: 1.0 }));
		} else if (this.fts5Enabled) {
			const ftsQuery = buildFtsQuery(trimmed);
			if (ftsQuery) {
				try {
					const rows = this.db
						.prepare(
							`SELECT p.*, bm25(posts_fts) AS bm25_rank,
							        (SELECT COUNT(*) FROM post_refs r WHERE r.to_post_id = p.id) AS citations
							 FROM posts_fts
							 JOIN posts p ON p.id = posts_fts.post_id
							 WHERE posts_fts MATCH ?
							 ${options.kindFilter ? "AND p.kind = ?" : ""}
							 ORDER BY bm25_rank ASC
							 LIMIT ?`,
						)
						.all(
							...(options.kindFilter
								? [ftsQuery, options.kindFilter, candidateLimit]
								: [ftsQuery, candidateLimit]),
						) as unknown as Array<RawPostRow & { bm25_rank: number }>;

					// SQLite FTS5 bm25() returns smaller (more negative) values for better matches.
					candidates = rows.map((row) => {
						const relevance = Math.max(0.1, -Number(row.bm25_rank) + 1.0);
						return { post: this.hydratePost(row), rawBm25: relevance };
					});
				} catch {
					candidates = this.fallbackBm25Search(trimmed, options.kindFilter, candidateLimit);
				}
			}
		} else {
			candidates = this.fallbackBm25Search(trimmed, options.kindFilter, candidateLimit);
		}

		// Normalize BM25 into [0.1, 1.0] then apply citation boost and verification weight.
		const maxBm25 = candidates.reduce((max, c) => Math.max(max, c.rawBm25), 1.0);
		const ranked: RankedSearchHit[] = candidates.map(({ post, rawBm25 }) => {
			const normBm25 = rawBm25 / maxBm25;
			const citationBoost = 1 + Math.log(1 + post.citations);
			const score = normBm25 * citationBoost * verificationWeight(post.verified);
			return {
				post,
				score,
				bm25Score: normBm25,
				excerpt: makeExcerpt(post.body),
			};
		});

		ranked.sort((a, b) => b.score - a.score || b.post.createdAt - a.post.createdAt);
		const top = ranked.slice(0, k);

		if (options.actorAlias) {
			this.logCoordEvent("search", options.actorAlias, undefined, {
				query: redactSecrets(trimmed).text.slice(0, 120),
				k,
				returned: top.length,
				postIds: top.map((h) => h.post.id),
			});
		}

		return top;
	}

	private fallbackBm25Search(
		query: string,
		kindFilter: PostKind | undefined,
		limit: number,
	): Array<{ post: PostRecord; rawBm25: number }> {
		const rows = this.db
			.prepare(
				`SELECT p.*, (SELECT COUNT(*) FROM post_refs r WHERE r.to_post_id = p.id) AS citations
				 FROM posts p
				 ${kindFilter ? "WHERE p.kind = ?" : ""}`,
			)
			.all(...(kindFilter ? [kindFilter] : [])) as unknown as RawPostRow[];

		const byId = new Map<string, PostRecord>();
		const docs = rows.map((row) => {
			const post = this.hydratePost(row);
			byId.set(post.id, post);
			return { id: post.id, text: `${post.title} ${post.body} ${post.tags.join(" ")}` };
		});
		const ranked = rankDocumentsBm25(docs, query, limit);
		return ranked
			.map((hit) => {
				const post = byId.get(hit.id);
				return post ? { post, rawBm25: hit.score } : undefined;
			})
			.filter((entry): entry is { post: PostRecord; rawBm25: number } => entry !== undefined);
	}

	/** Fetch a single post in full by address (`P001`, etc.). */
	visitPost(postId: string, actorAlias?: string): PostRecord | undefined {
		const row = this.db
			.prepare(
				`SELECT p.*, (SELECT COUNT(*) FROM post_refs r WHERE r.to_post_id = p.id) AS citations
				 FROM posts p WHERE p.id = ?`,
			)
			.get(postId) as unknown as RawPostRow | undefined;
		if (!row) return undefined;
		if (actorAlias) {
			this.logCoordEvent("visit", actorAlias, row.author_alias, { postId });
		}
		return this.hydratePost(row);
	}

	listAllPosts(): PostRecord[] {
		const rows = this.db
			.prepare(
				`SELECT p.*, (SELECT COUNT(*) FROM post_refs r WHERE r.to_post_id = p.id) AS citations
				 FROM posts p ORDER BY p.created_at ASC`,
			)
			.all() as unknown as RawPostRow[];
		return rows.map((row) => this.hydratePost(row));
	}

	updatePostVerificationStatus(postId: string, status: VerificationStatus): void {
		this.db.prepare("UPDATE posts SET verified = ? WHERE id = ?").run(status, postId);
	}

	private hydratePost(row: RawPostRow): PostRecord {
		const refRows = this.db
			.prepare("SELECT to_post_id FROM post_refs WHERE from_post_id = ?")
			.all(row.id) as unknown as Array<{ to_post_id: string }>;
		let artifactRefs: ArtifactRef[] = [];
		try {
			artifactRefs = JSON.parse(row.artifact_refs) as ArtifactRef[];
		} catch {
			artifactRefs = [];
		}
		return {
			id: row.id,
			runId: row.run_id,
			authorAlias: row.author_alias,
			kind: row.kind as PostKind,
			title: row.title,
			body: row.body,
			tags: row.tags ? row.tags.split(" ").filter(Boolean) : [],
			refs: refRows.map((r) => r.to_post_id),
			artifactRefs,
			verified: row.verified as VerificationStatus,
			citations: Number(row.citations ?? 0),
			createdAt: Number(row.created_at),
		};
	}

	/** Read one typed state entry or all entries when `key` is omitted. */
	getState(key?: string): StateEntry[] {
		const rows = key
			? (this.db.prepare("SELECT * FROM state_kv WHERE key = ?").all(key) as unknown as RawStateRow[])
			: (this.db.prepare("SELECT * FROM state_kv ORDER BY key ASC").all() as unknown as RawStateRow[]);
		return rows.map((row) => ({
			key: row.key,
			schemaId: row.schema_id as SwarmStateSchemaId,
			version: Number(row.version),
			ownerRole: row.owner_role as SwarmRole,
			value: JSON.parse(row.value_json) as Record<string, unknown>,
			updatedBy: row.updated_by,
			updatedAt: Number(row.updated_at),
		}));
	}

	/**
	 * Deterministically validate and transactionally commit a typed state mutation.
	 * Uses optimistic versioning (`expectedVersion === 0` for new keys, or current version for updates).
	 */
	proposeState(input: {
		key: string;
		schemaId: SwarmStateSchemaId;
		value: Record<string, unknown>;
		expectedVersion: number;
		actorAlias: string;
		actorRole: SwarmRole;
		reason: string;
	}): StateMutationResult {
		const now = Date.now();
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const existingRow = this.db.prepare("SELECT * FROM state_kv WHERE key = ?").get(input.key) as unknown as
				| RawStateRow
				| undefined;
			const currentVersion = existingRow ? Number(existingRow.version) : 0;

			if (input.expectedVersion !== currentVersion) {
				this.insertCoordEvent("state_rejected", input.actorAlias, undefined, {
					key: input.key,
					reason: "version_conflict",
					expectedVersion: input.expectedVersion,
					currentVersion,
				});
				this.db.exec("COMMIT");
				return {
					kind: "rejected",
					error: `Optimistic version conflict on '${input.key}': expected v${input.expectedVersion}, current is v${currentVersion}`,
					currentVersion,
				};
			}

			const existingValue = existingRow
				? (JSON.parse(existingRow.value_json) as Record<string, unknown>)
				: undefined;

			const check = validateStateContract({
				key: input.key,
				schemaId: input.schemaId,
				actorAlias: input.actorAlias,
				actorRole: input.actorRole,
				existingValue,
				proposedValue: input.value,
				hasPassingOracle: (verificationIds, key) => this.hasPassingOracleFor(verificationIds, key),
			});

			if (check.kind === "invalid") {
				this.insertCoordEvent("state_rejected", input.actorAlias, undefined, {
					key: input.key,
					reason: check.reason,
				});
				this.db.exec("COMMIT");
				return {
					kind: "rejected",
					error: check.reason,
					currentVersion,
				};
			}

			const nextVersion = currentVersion + 1;
			const valueJson = JSON.stringify(input.value);
			const ownerRole: SwarmRole = existingRow ? (existingRow.owner_role as SwarmRole) : input.actorRole;

			if (existingRow) {
				this.db
					.prepare(
						`UPDATE state_kv SET schema_id = ?, version = ?, value_json = ?, updated_by = ?, updated_at = ?
						 WHERE key = ?`,
					)
					.run(input.schemaId, nextVersion, valueJson, input.actorAlias, now, input.key);
			} else {
				this.db
					.prepare(
						`INSERT INTO state_kv (key, schema_id, version, owner_role, value_json, updated_by, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(input.key, input.schemaId, nextVersion, ownerRole, valueJson, input.actorAlias, now);
			}

			this.db
				.prepare(
					`INSERT INTO state_history (key, version, value_json, actor_alias, reason, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)`,
				)
				.run(input.key, nextVersion, valueJson, input.actorAlias, redactSecrets(input.reason).text, now);

			this.insertCoordEvent("state_patch", input.actorAlias, undefined, {
				key: input.key,
				schemaId: input.schemaId,
				version: nextVersion,
			});
			this.db.exec("COMMIT");

			return {
				kind: "committed",
				entry: {
					key: input.key,
					schemaId: input.schemaId,
					version: nextVersion,
					ownerRole,
					value: input.value,
					updatedBy: input.actorAlias,
					updatedAt: now,
				},
			};
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/**
	 * STORM-style write-time file lease + disk SHA-256 freshness check for `inherit` workspace writers.
	 */
	acquireFileLease(options: {
		filePath: string;
		workerAlias: string;
		baseSha256?: string;
		ttlMs?: number;
	}): FileLeaseCheckResult {
		const absPath = resolve(options.filePath);
		const now = Date.now();
		const ttl = Math.max(5_000, options.ttlMs ?? DEFAULT_LEASE_TTL_MS);
		const diskSha = sha256File(absPath) ?? "NEW_FILE";

		this.db.exec("BEGIN IMMEDIATE");
		try {
			// Prune expired leases first.
			this.db.prepare("DELETE FROM file_leases WHERE expires_at <= ?").run(now);

			const existing = this.db.prepare("SELECT * FROM file_leases WHERE file_path = ?").get(absPath) as unknown as
				| RawLeaseRow
				| undefined;

			if (existing && existing.worker_alias !== options.workerAlias) {
				this.insertCoordEvent("lease_conflict", options.workerAlias, existing.worker_alias, {
					filePath: absPath,
					reason: "held_by_peer",
				});
				this.db.exec("COMMIT");
				return {
					kind: "conflict",
					reason: `File lease conflict on ${absPath}: currently held by ${existing.worker_alias} until ${new Date(existing.expires_at).toISOString()}`,
					heldBy: existing.worker_alias,
					currentDiskSha256: diskSha,
				};
			}

			if (options.baseSha256 && options.baseSha256 !== diskSha) {
				this.insertCoordEvent("lease_conflict", options.workerAlias, existing?.worker_alias, {
					filePath: absPath,
					reason: "stale_base_sha256",
				});
				this.db.exec("COMMIT");
				return {
					kind: "conflict",
					reason: `Write-time staleness conflict on ${absPath}: file changed on disk since last read (expected ${options.baseSha256.slice(0, 12)}, disk is ${diskSha.slice(0, 12)}). Re-read the file before editing.`,
					currentDiskSha256: diskSha,
					expectedSha256: options.baseSha256,
				};
			}

			const expiresAt = now + ttl;
			this.db
				.prepare(
					`INSERT INTO file_leases (file_path, worker_alias, base_sha256, acquired_at, expires_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(file_path) DO UPDATE SET
						worker_alias = excluded.worker_alias,
						base_sha256 = excluded.base_sha256,
						acquired_at = excluded.acquired_at,
						expires_at = excluded.expires_at`,
				)
				.run(absPath, options.workerAlias, diskSha, now, expiresAt);

			this.insertCoordEvent("lease_granted", options.workerAlias, undefined, { filePath: absPath });
			this.db.exec("COMMIT");

			return {
				kind: "granted",
				lease: {
					filePath: absPath,
					workerAlias: options.workerAlias,
					baseSha256: diskSha,
					acquiredAt: now,
					expiresAt,
				},
			};
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	releaseFileLeases(workerAlias: string, filePath?: string): number {
		if (filePath) {
			const absPath = resolve(filePath);
			const res = this.db
				.prepare("DELETE FROM file_leases WHERE worker_alias = ? AND file_path = ?")
				.run(workerAlias, absPath);
			return Number(res.changes ?? 0);
		}
		const res = this.db.prepare("DELETE FROM file_leases WHERE worker_alias = ?").run(workerAlias);
		return Number(res.changes ?? 0);
	}

	/** Record a Tier 1 deterministic oracle or Tier 2 objective verifier result. */
	recordVerification(input: {
		targetType: "post" | "state" | "worktree" | "run";
		targetId: string;
		tier: "oracle" | "objective";
		command?: string;
		exitCode?: number;
		passed: boolean;
		evidencePath?: string;
		summary: string;
		verifierAlias: string;
	}): VerificationRecord {
		const id = `V${String(++this.verifySeq).padStart(3, "0")}`;
		const now = Date.now();
		const redactedSummary = redactSecrets(input.summary).text;

		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db
				.prepare(
					`INSERT INTO verifications (id, target_type, target_id, tier, command, exit_code, passed, evidence_path, summary, verifier_alias, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					input.targetType,
					input.targetId,
					input.tier,
					input.command ?? null,
					input.exitCode ?? null,
					input.passed ? 1 : 0,
					input.evidencePath ?? null,
					redactedSummary,
					input.verifierAlias,
					now,
				);

			if (input.targetType === "post") {
				const nextStatus: VerificationStatus = input.passed
					? input.tier === "objective"
						? "accepted"
						: "oracle_passed"
					: "oracle_failed";
				this.db.prepare("UPDATE posts SET verified = ? WHERE id = ?").run(nextStatus, input.targetId);
			}

			this.insertCoordEvent("verify", input.verifierAlias, undefined, {
				verificationId: id,
				targetType: input.targetType,
				targetId: input.targetId,
				tier: input.tier,
				passed: input.passed,
				exitCode: input.exitCode,
			});
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}

		return {
			id,
			targetType: input.targetType,
			targetId: input.targetId,
			tier: input.tier,
			command: input.command,
			exitCode: input.exitCode,
			passed: input.passed,
			evidencePath: input.evidencePath,
			summary: redactedSummary,
			verifierAlias: input.verifierAlias,
			createdAt: now,
		};
	}

	listVerifications(targetId?: string): VerificationRecord[] {
		const rows = targetId
			? (this.db
					.prepare("SELECT * FROM verifications WHERE target_id = ? ORDER BY created_at ASC")
					.all(targetId) as unknown as RawVerificationRow[])
			: (this.db
					.prepare("SELECT * FROM verifications ORDER BY created_at ASC")
					.all() as unknown as RawVerificationRow[]);
		return rows.map((row) => ({
			id: row.id,
			targetType: row.target_type as VerificationRecord["targetType"],
			targetId: row.target_id,
			tier: row.tier as VerificationRecord["tier"],
			command: row.command ?? undefined,
			exitCode: row.exit_code ?? undefined,
			passed: row.passed === 1,
			evidencePath: row.evidence_path ?? undefined,
			summary: row.summary,
			verifierAlias: row.verifier_alias,
			createdAt: Number(row.created_at),
		}));
	}

	private hasPassingOracleFor(verificationIds: readonly string[], key: string): boolean {
		for (const vid of verificationIds) {
			const row = this.db.prepare("SELECT passed FROM verifications WHERE id = ? AND tier = 'oracle'").get(vid) as
				| { passed: number }
				| undefined;
			if (row?.passed === 1) return true;
		}
		const byTarget = this.db
			.prepare("SELECT passed FROM verifications WHERE target_id = ? AND tier = 'oracle' AND passed = 1 LIMIT 1")
			.get(key) as { passed: number } | undefined;
		return byTarget?.passed === 1;
	}

	logCoordEvent(
		eventType: CoordEventType,
		actorAlias: string,
		targetAlias: string | undefined,
		meta: Record<string, unknown>,
	): void {
		this.insertCoordEvent(eventType, actorAlias, targetAlias, meta);
	}

	private insertCoordEvent(
		eventType: CoordEventType,
		actorAlias: string,
		targetAlias: string | undefined,
		meta: Record<string, unknown>,
	): void {
		this.db
			.prepare(
				`INSERT INTO coord_events (ts, event_type, actor_alias, target_alias, meta_json)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.run(Date.now(), eventType, actorAlias, targetAlias ?? null, JSON.stringify(meta));
	}

	listCoordEvents(limit = 500): CoordEventRecord[] {
		const rows = this.db
			.prepare("SELECT * FROM coord_events ORDER BY id ASC LIMIT ?")
			.all(limit) as unknown as RawCoordEventRow[];
		return rows.map((row) => ({
			id: Number(row.id),
			ts: Number(row.ts),
			eventType: row.event_type as CoordEventType,
			actorAlias: row.actor_alias,
			targetAlias: row.target_alias ?? undefined,
			meta: JSON.parse(row.meta_json) as Record<string, unknown>,
		}));
	}

	/**
	 * Build the compact (<500 tokens) pinned "State of Play" orientation header injected at the tail
	 * of worker prompts instead of dumping rolling board transcripts (preserves O(k) context + APC prefix).
	 */
	buildPinnedStateOfPlay(): string {
		const entries = this.getState();
		const goal = entries.find((e) => e.schemaId === "swarm.goal");
		const tasks = entries.filter((e) => e.schemaId === "swarm.task");
		const decisions = entries.filter((e) => e.schemaId === "swarm.decision");
		const totalPosts = (this.db.prepare("SELECT COUNT(*) AS cnt FROM posts").get() as { cnt: number }).cnt;

		const lines: string[] = [`Swarm Run ${this.runId} | Board posts: ${totalPosts}`];
		if (goal) {
			lines.push(`Goal: ${String(goal.value.objective ?? "").slice(0, 200)}`);
		}
		if (tasks.length > 0) {
			lines.push("Tasks:");
			for (const task of tasks.slice(0, 12)) {
				const v = task.value;
				lines.push(
					`- ${task.key} (v${task.version}) [${String(v.status)}] owner=${String(v.ownerAlias || "unassigned")}: ${String(v.title).slice(0, 80)}`,
				);
			}
		}
		if (decisions.length > 0) {
			lines.push(`Decisions (${decisions.length}): ${decisions.map((d) => d.key).join(", ")}`);
		}
		lines.push("Use board_search(query, k) for targeted findings; board_visit(id) to read one post in full.");
		return lines.join("\n");
	}
}
