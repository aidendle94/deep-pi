/**
 * Lightweight authenticated Unix domain socket IPC client used inside isolated worker processes
 * (`builtin:swarm-worker`) to communicate with the host Blackboard IPC server.
 */

import { connect } from "node:net";
import { attachJsonlLineReader, serializeJsonLine } from "../../modes/rpc/jsonl.ts";
import type { SwarmIpcAction, SwarmIpcEnvelope, SwarmIpcResponse } from "./types.ts";

export class SwarmIpcClient {
	private readonly socketPath: string;
	private readonly token: string;
	private seq = 0;

	constructor(socketPath: string, token: string) {
		this.socketPath = socketPath;
		this.token = token;
	}

	/** Send one authenticated JSONL request to the host Blackboard server and await its response. */
	call<T = unknown>(action: SwarmIpcAction, timeoutMs = 10_000): Promise<T> {
		const id = `ipc-${++this.seq}-${Date.now()}`;
		const envelope: SwarmIpcEnvelope = { id, token: this.token, action };

		return new Promise<T>((resolveCall, rejectCall) => {
			let settled = false;
			const socket = connect(this.socketPath);

			const finish = (err: Error | null, value?: T) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				stopReader();
				socket.destroy();
				if (err) rejectCall(err);
				else resolveCall(value as T);
			};

			const timer = setTimeout(() => {
				finish(new Error(`Swarm IPC ${action.op} timed out after ${timeoutMs}ms`));
			}, timeoutMs);

			const stopReader = attachJsonlLineReader(socket, (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				try {
					const parsed = JSON.parse(trimmed) as SwarmIpcResponse;
					if (parsed.id !== id) return;
					if (parsed.ok) {
						finish(null, parsed.data as T);
					} else {
						finish(new Error(parsed.error));
					}
				} catch (error) {
					finish(error instanceof Error ? error : new Error("Invalid IPC response JSON"));
				}
			});

			socket.once("connect", () => {
				socket.write(serializeJsonLine(envelope));
			});
			socket.once("error", (error) => {
				finish(new Error(`Swarm IPC connection error (${this.socketPath}): ${error.message}`));
			});
			socket.once("close", () => {
				if (!settled) {
					finish(new Error(`Swarm IPC socket closed before response to ${action.op}`));
				}
			});
		});
	}
}
