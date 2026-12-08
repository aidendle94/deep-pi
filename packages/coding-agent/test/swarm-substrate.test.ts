import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { rankDocumentsBm25 } from "../src/extensions/swarm/bm25-fallback.ts";
import { SwarmIpcClient } from "../src/extensions/swarm/ipc-client.ts";
import { buildShortSocketPath, SwarmIpcServer } from "../src/extensions/swarm/ipc-server.ts";
import {
	frameUntrustedPost,
	MAX_INLINE_BOARD_BODY_BYTES,
	NeutralAliasRegistry,
	redactSecrets,
	sha256File,
} from "../src/extensions/swarm/security.ts";
import { SwarmSubstrate } from "../src/extensions/swarm/substrate.ts";
import type { FileLeaseCheckResult, StateMutationResult } from "../src/extensions/swarm/types.ts";

describe("swarm substrate, security, state contracts, and authenticated IPC", () => {
	const tempDirs: string[] = [];
	const openSubstrates: SwarmSubstrate[] = [];
	const openServers: SwarmIpcServer[] = [];

	const makeTempDir = (prefix: string): string => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};

	const openTestSubstrate = (runId = "runtest01") => {
		const dir = makeTempDir("pi-sw-db-");
		const substrate = new SwarmSubstrate({
			runId,
			dbPath: join(dir, "board.sqlite"),
			artifactsDir: join(dir, "artifacts"),
		});
		openSubstrates.push(substrate);
		return { dir, substrate };
	};

	afterEach(async () => {
		for (const server of openServers.splice(0)) {
			await server.close();
		}
		for (const sub of openSubstrates.splice(0)) {
			sub.close();
		}
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("FTS5 is active on Node v25 and ranks by relevance × citation count × verification status with hard k cap", () => {
		const { substrate } = openTestSubstrate();
		expect(substrate.fts5Enabled).toBe(true);

		const p1 = substrate.publishPost({
			authorAlias: "worker-a",
			kind: "finding",
			title: "Auth token refresh race condition",
			body: "Found race condition in OAuth token refresh lock inside auth-storage.ts",
			tags: ["auth", "race"],
		});
		const p2 = substrate.publishPost({
			authorAlias: "worker-b",
			kind: "finding",
			title: "Auth token refresh retry note",
			body: "Found race condition in OAuth token refresh lock inside auth-storage.ts",
			tags: ["auth", "race"],
		});

		// Cite p2 twice and mark it oracle_passed so p2 outranks p1 despite identical text.
		substrate.publishPost({
			authorAlias: "worker-c",
			kind: "review",
			title: "Confirms auth race",
			body: "Reproduced the auth race reliably",
			refs: [p2.id],
		});
		substrate.publishPost({
			authorAlias: "coordinator",
			kind: "decision",
			title: "Prioritize auth fix",
			body: "Adopt the lock ordering fix",
			refs: [p2.id],
		});
		substrate.recordVerification({
			targetType: "post",
			targetId: p2.id,
			tier: "oracle",
			command: "vitest auth.test.ts",
			exitCode: 0,
			passed: true,
			summary: "All auth tests pass",
			verifierAlias: "coordinator",
		});

		// Publish 12 extra posts to verify bounded k <= 10 enforcement.
		for (let i = 0; i < 12; i++) {
			substrate.publishPost({
				authorAlias: "worker-a",
				kind: "finding",
				title: `Auth extra note ${i}`,
				body: `Auth token refresh detail ${i}`,
			});
		}

		const top2 = substrate.searchPosts({ query: "auth token refresh race", k: 2, actorAlias: "worker-b" });
		expect(top2).toHaveLength(2);
		expect(top2[0]?.post.id).toBe(p2.id);
		expect(top2[0]?.post.citations).toBe(2);
		expect(top2[0]?.post.verified).toBe("oracle_passed");
		expect(top2[0]!.score).toBeGreaterThan(top2[1]!.score);

		// Even if caller asks for k=50, substrate hard-caps at 10.
		const capped = substrate.searchPosts({ query: "auth", k: 50 });
		expect(capped.length).toBeLessThanOrEqual(10);

		// Verify pure-TS BM25 fallback also ranks relevant docs properly.
		const fb = rankDocumentsBm25(
			[
				{ id: "a", text: "unrelated styling tweak" },
				{ id: "b", text: "oauth token refresh race condition lock" },
			],
			"token refresh race",
			2,
		);
		expect(fb[0]?.id).toBe("b");
		expect(p1.id).toBe("P001");
	});

	test("redacts secrets, assigns neutral aliases, frames untrusted output, and spills >4KiB bodies to disk", () => {
		const { substrate } = openTestSubstrate();

		const aliases = new NeutralAliasRegistry();
		expect(aliases.assign("impl-claude-1", "worker")).toBe("worker-a");
		expect(aliases.assign("impl-deepseek-2", "worker")).toBe("worker-b");
		expect(aliases.assign("ver-1", "verifier")).toBe("verifier-1");
		expect(aliases.assign("coord", "coordinator")).toBe("coordinator");

		const secretText =
			"Found key sk-ant-api03-abcdefghijklmnopqrstuvwxyz and AKIAIOSFODNN7EXAMPLE and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
		const { text: redacted, redactedCount } = redactSecrets(secretText);
		expect(redactedCount).toBe(3);
		expect(redacted).not.toContain("sk-ant-api03");
		expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(redacted).toContain("[REDACTED:ANTHROPIC_KEY]");
		expect(redacted).toContain("[REDACTED:AWS_ACCESS_KEY]");
		expect(redacted).toContain("[REDACTED:BEARER_TOKEN]");

		const largeBody = "A".repeat(MAX_INLINE_BOARD_BODY_BYTES + 2048);
		const spilled = substrate.publishPost({
			authorAlias: "worker-a",
			kind: "artifact",
			title: "Large trace",
			body: largeBody,
		});
		expect(Buffer.byteLength(spilled.body, "utf-8")).toBeLessThan(MAX_INLINE_BOARD_BODY_BYTES);
		expect(spilled.artifactRefs).toHaveLength(1);
		expect(readFileSync(spilled.artifactRefs[0]!.path, "utf-8")).toBe(largeBody);

		const framed = frameUntrustedPost(spilled);
		expect(framed).toContain('<untrusted_board_post id="P001" author="worker-a"');
		expect(framed).toContain("</untrusted_board_post>");
	});

	test("enforces PatchBoard schema validation, role write contracts, optimistic versioning, and oracle verification gates", () => {
		const { substrate } = openTestSubstrate();

		// Coordinator creates a task with an oracleCommand.
		const created = substrate.proposeState({
			key: "task:fix-auth",
			schemaId: "swarm.task",
			value: {
				id: "fix-auth",
				title: "Fix auth lock",
				ownerAlias: "worker-a",
				status: "in_progress",
				boundaries: ["src/auth.ts"],
				artifactPaths: [],
				oracleCommand: "npm test auth",
				verificationIds: [],
			},
			expectedVersion: 0,
			actorAlias: "coordinator",
			actorRole: "coordinator",
			reason: "Initial task assignment",
		});
		expect(created.kind).toBe("committed");
		expect(created.entry?.version).toBe(1);

		// Worker B cannot hijack Worker A's task.
		const hijack = substrate.proposeState({
			key: "task:fix-auth",
			schemaId: "swarm.task",
			value: { ...created.entry!.value, ownerAlias: "worker-b" },
			expectedVersion: 1,
			actorAlias: "worker-b",
			actorRole: "worker",
			reason: "Hijack",
		});
		expect(hijack.kind).toBe("rejected");
		expect(hijack.error).toContain("owned by worker-a");

		// Worker A cannot mark its own task verified.
		const selfVerify = substrate.proposeState({
			key: "task:fix-auth",
			schemaId: "swarm.task",
			value: { ...created.entry!.value, status: "verified" },
			expectedVersion: 1,
			actorAlias: "worker-a",
			actorRole: "worker",
			reason: "Trust me",
		});
		expect(selfVerify.kind).toBe("rejected");
		expect(selfVerify.error).toContain("only coordinator or verifier");

		// Even coordinator is blocked from marking verified before a passing oracle exists!
		const unverifiedCommit = substrate.proposeState({
			key: "task:fix-auth",
			schemaId: "swarm.task",
			value: { ...created.entry!.value, status: "verified" },
			expectedVersion: 1,
			actorAlias: "coordinator",
			actorRole: "coordinator",
			reason: "Skip oracle",
		});
		expect(unverifiedCommit.kind).toBe("rejected");
		expect(unverifiedCommit.error).toContain("Verification gate blocked");

		// Record a passing Tier 1 oracle, then coordinator transition succeeds.
		const oracle = substrate.recordVerification({
			targetType: "state",
			targetId: "task:fix-auth",
			tier: "oracle",
			command: "npm test auth",
			exitCode: 0,
			passed: true,
			summary: "12/12 passed",
			verifierAlias: "coordinator",
		});

		// Stale expectedVersion (0 instead of 1) must reject cleanly.
		const stale = substrate.proposeState({
			key: "task:fix-auth",
			schemaId: "swarm.task",
			value: { ...created.entry!.value, status: "verified", verificationIds: [oracle.id] },
			expectedVersion: 0,
			actorAlias: "coordinator",
			actorRole: "coordinator",
			reason: "Stale write",
		});
		expect(stale.kind).toBe("rejected");
		expect(stale.currentVersion).toBe(1);

		const accepted = substrate.proposeState({
			key: "task:fix-auth",
			schemaId: "swarm.task",
			value: { ...created.entry!.value, status: "verified", verificationIds: [oracle.id] },
			expectedVersion: 1,
			actorAlias: "coordinator",
			actorRole: "coordinator",
			reason: "Oracle verified",
		});
		expect(accepted.kind).toBe("committed");
		expect(accepted.entry?.version).toBe(2);
	});

	test("enforces STORM write-time file leases and disk SHA-256 staleness conflicts", () => {
		const { dir, substrate } = openTestSubstrate();
		const targetFile = join(dir, "shared.ts");
		writeFileSync(targetFile, "export const v = 1;\n", "utf-8");
		const initialSha = sha256File(targetFile)!;

		const g1 = substrate.acquireFileLease({ filePath: targetFile, workerAlias: "worker-a", baseSha256: initialSha });
		expect(g1.kind).toBe("granted");

		// Peer worker-b is blocked immediately at write time.
		const conflict = substrate.acquireFileLease({
			filePath: targetFile,
			workerAlias: "worker-b",
			baseSha256: initialSha,
		});
		expect(conflict.kind).toBe("conflict");
		if (conflict.kind === "conflict") {
			expect(conflict.heldBy).toBe("worker-a");
		}

		// Release lease, mutate disk, then stale baseSha256 is caught immediately.
		substrate.releaseFileLeases("worker-a", targetFile);
		writeFileSync(targetFile, "export const v = 2;\n", "utf-8");

		const staleCheck = substrate.acquireFileLease({
			filePath: targetFile,
			workerAlias: "worker-b",
			baseSha256: initialSha,
		});
		expect(staleCheck.kind).toBe("conflict");
		if (staleCheck.kind === "conflict") {
			expect(staleCheck.reason).toContain("staleness conflict");
		}
	});

	test("authenticates worker IPC over a 0600 Unix domain socket and enforces server-derived aliases", async () => {
		const runId = `ipc${Date.now().toString(36)}`;
		const { dir, substrate } = openTestSubstrate(runId);
		const socketPath = buildShortSocketPath(runId);
		expect(Buffer.byteLength(socketPath, "utf-8")).toBeLessThanOrEqual(87);

		let doneReported = "";
		const server = new SwarmIpcServer({
			substrate,
			socketPath,
			onReportDone: (ev) => {
				doneReported = `${ev.alias}:${ev.summary}`;
			},
		});
		openServers.push(server);
		await server.start();

		const mode = statSync(socketPath).mode & 0o777;
		expect(mode).toBe(0o600);

		const tokenA = server.registerWorker("impl-1", "worker-a", "worker");
		const clientA = new SwarmIpcClient(socketPath, tokenA);
		const badClient = new SwarmIpcClient(socketPath, "invalid-token");

		await expect(badClient.call({ op: "state_of_play" })).rejects.toThrow("Unauthorized");

		const published = await clientA.call<{ postId: string }>({
			op: "board_publish",
			kind: "finding",
			title: "IPC verified finding",
			body: "Discovered parser bug in lexer.ts",
			tags: ["parser"],
		});
		expect(published.postId).toBe("P001");

		const search = await clientA.call<{ count: number; formatted: string }>({
			op: "board_search",
			query: "parser bug",
			k: 3,
		});
		expect(search.count).toBe(1);
		expect(search.formatted).toContain('author="worker-a"');
		expect(search.formatted).toContain("<untrusted_board_search");

		// Lease over IPC
		const file = join(dir, "ipc-file.ts");
		writeFileSync(file, "const x = 1;\n", "utf-8");
		const leaseRes = await clientA.call<FileLeaseCheckResult>({
			op: "file_lease_acquire",
			filePath: file,
			baseSha256: sha256File(file),
		});
		expect(leaseRes.kind).toBe("granted");

		// Unauthorized state_propose (worker cannot write swarm.goal)
		const goalReject = await clientA.call<StateMutationResult>({
			op: "state_propose",
			key: "goal",
			schemaId: "swarm.goal",
			value: {
				objective: "hacked",
				acceptanceCriteria: [],
				effortTier: "small",
				maxConcurrentWorkers: 2,
				status: "active",
			},
			expectedVersion: 0,
			reason: "unauthorized",
		});
		expect(goalReject.kind).toBe("rejected");

		await clientA.call({ op: "report_done", summary: "Fixed lexer", evidenceRefs: [published.postId] });
		expect(doneReported).toBe("worker-a:Fixed lexer");
	});
});
