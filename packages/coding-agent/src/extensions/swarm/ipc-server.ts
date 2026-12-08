/**
 * Host-owned authenticated Unix domain socket IPC server (`0600`).
 *
 * Isolated worker processes NEVER open `board.sqlite` directly. Every request carries a 256-bit
 * per-worker capability token verified with `timingSafeEqual`; the server derives `actorAlias` and
 * `actorRole` solely from that token so workers cannot spoof identities or bypass write contracts.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachJsonlLineReader, serializeJsonLine } from "../../modes/rpc/jsonl.ts";
import { frameUntrustedPost, frameUntrustedSearchHits } from "./security.ts";
import type { SwarmSubstrate } from "./substrate.ts";
import type { SwarmIpcAction, SwarmIpcEnvelope, SwarmIpcResponse, SwarmRole } from "./types.ts";

export interface RegisteredWorkerCredential {
	token: string;
	tokenBuffer: Buffer;
	workerId: string;
	alias: string;
	role: SwarmRole;
}

export type OnReportDoneCallback = (event: {
	workerId: string;
	alias: string;
	summary: string;
	evidenceRefs: string[];
	artifactPaths: string[];
}) => void;

/** Build a macOS-safe short Unix domain socket path (strictly <= 87 bytes). */
export function buildShortSocketPath(runId: string): string {
	const shortId = runId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || randomBytes(4).toString("hex");
	const sockPath = join("/tmp", `pi-sw-${shortId}.sock`);
	if (Buffer.byteLength(sockPath, "utf-8") <= 87) {
		return sockPath;
	}
	return join(tmpdir(), `p-${shortId.slice(0, 8)}.sock`);
}

function isIpcEnvelope(value: unknown): value is SwarmIpcEnvelope {
	if (typeof value !== "object" || value === null) return false;
	const rec = value as { id?: unknown; token?: unknown; action?: unknown };
	return (
		typeof rec.id === "string" &&
		typeof rec.token === "string" &&
		typeof rec.action === "object" &&
		rec.action !== null &&
		typeof (rec.action as { op?: unknown }).op === "string"
	);
}

export class SwarmIpcServer {
	readonly socketPath: string;
	private readonly substrate: SwarmSubstrate;
	private readonly credentials: RegisteredWorkerCredential[] = [];
	private readonly onReportDone?: OnReportDoneCallback;
	private server: Server | null = null;
	private readonly sockets = new Set<Socket>();

	constructor(options: {
		substrate: SwarmSubstrate;
		socketPath?: string;
		onReportDone?: OnReportDoneCallback;
	}) {
		this.substrate = options.substrate;
		this.socketPath = options.socketPath ?? buildShortSocketPath(options.substrate.runId);
		this.onReportDone = options.onReportDone;
	}

	/** Issue a random 256-bit capability token bound to one worker's neutral alias and role. */
	registerWorker(workerId: string, alias: string, role: SwarmRole): string {
		const token = randomBytes(32).toString("hex");
		this.credentials.push({
			token,
			tokenBuffer: Buffer.from(token, "utf-8"),
			workerId,
			alias,
			role,
		});
		return token;
	}

	/** Revoke a worker's token and release any active file leases it held. */
	revokeWorker(workerId: string): void {
		const idx = this.credentials.findIndex((c) => c.workerId === workerId);
		if (idx >= 0) {
			const [removed] = this.credentials.splice(idx, 1);
			if (removed) {
				this.substrate.releaseFileLeases(removed.alias);
			}
		}
	}

	private authenticate(token: string): RegisteredWorkerCredential | undefined {
		const candidate = Buffer.from(token, "utf-8");
		for (const cred of this.credentials) {
			if (candidate.length === cred.tokenBuffer.length && timingSafeEqual(candidate, cred.tokenBuffer)) {
				return cred;
			}
		}
		return undefined;
	}

	async start(): Promise<void> {
		if (this.server) return;
		if (existsSync(this.socketPath)) {
			rmSync(this.socketPath, { force: true });
		}

		await new Promise<void>((resolveStart, rejectStart) => {
			const server = createServer((socket) => this.handleConnection(socket));
			server.once("error", rejectStart);
			server.listen(this.socketPath, () => {
				server.removeListener("error", rejectStart);
				try {
					chmodSync(this.socketPath, 0o600);
				} catch {
					// Ignore on platforms that don't support socket chmod.
				}
				this.server = server;
				resolveStart();
			});
		});
	}

	async close(): Promise<void> {
		for (const socket of this.sockets) {
			socket.destroy();
		}
		this.sockets.clear();
		const server = this.server;
		this.server = null;
		if (server) {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
		if (existsSync(this.socketPath)) {
			try {
				rmSync(this.socketPath, { force: true });
			} catch {
				// Best-effort socket removal.
			}
		}
	}

	private handleConnection(socket: Socket): void {
		this.sockets.add(socket);
		const stopReader = attachJsonlLineReader(socket, (line) => {
			this.handleLine(socket, line);
		});
		socket.once("close", () => {
			stopReader();
			this.sockets.delete(socket);
		});
		socket.on("error", () => {
			stopReader();
			this.sockets.delete(socket);
		});
	}

	private handleLine(socket: Socket, line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			this.writeResponse(socket, { id: "unknown", ok: false, error: "Malformed JSON IPC request" });
			return;
		}

		if (!isIpcEnvelope(parsed)) {
			this.writeResponse(socket, { id: "unknown", ok: false, error: "Invalid IPC envelope" });
			return;
		}

		const principal = this.authenticate(parsed.token);
		if (!principal) {
			this.writeResponse(socket, { id: parsed.id, ok: false, error: "Unauthorized worker capability token" });
			return;
		}

		try {
			const data = this.dispatchAction(principal, parsed.action);
			this.writeResponse(socket, { id: parsed.id, ok: true, data });
		} catch (error) {
			this.writeResponse(socket, {
				id: parsed.id,
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private dispatchAction(principal: RegisteredWorkerCredential, action: SwarmIpcAction): unknown {
		switch (action.op) {
			case "board_publish": {
				const post = this.substrate.publishPost({
					authorAlias: principal.alias,
					kind: action.kind,
					title: action.title,
					body: action.body,
					tags: action.tags,
					refs: action.refs,
					artifactPaths: action.artifactPaths,
				});
				return { postId: post.id, citations: post.citations, artifactRefs: post.artifactRefs };
			}

			case "board_search": {
				const hits = this.substrate.searchPosts({
					query: action.query,
					k: action.k,
					kindFilter: action.kindFilter,
					actorAlias: principal.alias,
				});
				return {
					count: hits.length,
					formatted: frameUntrustedSearchHits(action.query, hits),
					ids: hits.map((h) => h.post.id),
				};
			}

			case "board_visit": {
				const post = this.substrate.visitPost(action.postId, principal.alias);
				if (!post) {
					return { found: false, formatted: `Post ${action.postId} not found.` };
				}
				return { found: true, formatted: frameUntrustedPost(post), post };
			}

			case "state_read": {
				const entries = this.substrate.getState(action.key);
				return { entries };
			}

			case "state_propose": {
				return this.substrate.proposeState({
					key: action.key,
					schemaId: action.schemaId,
					value: action.value,
					expectedVersion: action.expectedVersion,
					actorAlias: principal.alias,
					actorRole: principal.role,
					reason: action.reason,
				});
			}

			case "state_of_play": {
				return { text: this.substrate.buildPinnedStateOfPlay() };
			}

			case "file_lease_acquire": {
				return this.substrate.acquireFileLease({
					filePath: action.filePath,
					workerAlias: principal.alias,
					baseSha256: action.baseSha256,
					ttlMs: action.ttlMs,
				});
			}

			case "file_lease_release": {
				const released = this.substrate.releaseFileLeases(principal.alias, action.filePath);
				return { released };
			}

			case "report_done": {
				const post = this.substrate.publishPost({
					authorAlias: principal.alias,
					kind: "artifact",
					title: `Completion report from ${principal.alias}`,
					body: action.summary,
					refs: action.evidenceRefs,
					artifactPaths: action.artifactPaths,
					tags: ["done"],
				});
				this.substrate.logCoordEvent("report_done", principal.alias, "coordinator", {
					postId: post.id,
					evidenceRefs: action.evidenceRefs,
				});
				this.substrate.releaseFileLeases(principal.alias);
				this.onReportDone?.({
					workerId: principal.workerId,
					alias: principal.alias,
					summary: action.summary,
					evidenceRefs: action.evidenceRefs,
					artifactPaths: action.artifactPaths ?? [],
				});
				return { postId: post.id };
			}
		}
	}

	private writeResponse(socket: Socket, response: SwarmIpcResponse): void {
		if (socket.destroyed || !socket.writable) return;
		socket.write(serializeJsonLine(response));
	}
}
