/**
 * Host-side concurrency and KV-cache prefix stagger scheduler tuned for a single LAN DeepSeek V4.1
 * box (`http://192.168.50.176:8000`, `dsgb10`).
 *
 * Prevents simultaneous cold-prefix prefill stampedes and caps active concurrent worker slots.
 */

import { type DeepSeekHealthResult, DeepSeekLocalClient, resolveDeepSeekServerUrl } from "../deepseek-local/client.ts";

export const DEFAULT_MAX_CONCURRENT_WORKERS = 3;
export const HARD_MAX_CONCURRENT_WORKERS = 6;
export const DEFAULT_PREFIX_STAGGER_MS = 250;

export interface SlotSchedulerOptions {
	maxConcurrent?: number;
	prefillStaggerMs?: number;
	inferenceServerUrl?: string;
}

export interface SlotLease {
	readonly slotIndex: number;
	release(): void;
}

interface QueuedWaiter {
	resolve: (lease: SlotLease) => void;
	reject: (error: Error) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

function clampConcurrency(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_MAX_CONCURRENT_WORKERS;
	}
	return Math.max(1, Math.min(HARD_MAX_CONCURRENT_WORKERS, Math.floor(value)));
}

export class InferenceSlotScheduler {
	private maxConcurrent: number;
	private readonly prefillStaggerMs: number;
	private readonly inferenceServerUrl: string;
	private activeCount = 0;
	private nextSlotId = 0;
	private lastAcquireAt = 0;
	private readonly queue: QueuedWaiter[] = [];

	constructor(options: SlotSchedulerOptions = {}) {
		this.maxConcurrent = clampConcurrency(options.maxConcurrent);
		this.prefillStaggerMs = Math.max(0, options.prefillStaggerMs ?? DEFAULT_PREFIX_STAGGER_MS);
		this.inferenceServerUrl = options.inferenceServerUrl ?? resolveDeepSeekServerUrl();
	}

	get active(): number {
		return this.activeCount;
	}

	get queued(): number {
		return this.queue.length;
	}

	get capacity(): number {
		return this.maxConcurrent;
	}

	setMaxConcurrent(next: number): void {
		this.maxConcurrent = clampConcurrency(next);
		this.drainQueue();
	}

	/** Verify the LAN DeepSeek V4.1 server is up before launching a batch of workers. */
	async preflight(signal?: AbortSignal): Promise<DeepSeekHealthResult> {
		const client = new DeepSeekLocalClient(this.inferenceServerUrl);
		return client.checkHealth({ signal: signal ?? AbortSignal.timeout(4_000) });
	}

	/**
	 * Acquire an execution slot, queuing when `maxConcurrent` workers are already active.
	 * Applies a brief stagger between simultaneous launches so worker 1 warms the shared APC KV prefix.
	 */
	async acquire(signal?: AbortSignal): Promise<SlotLease> {
		if (signal?.aborted) {
			throw new Error("Slot acquisition aborted");
		}
		if (this.activeCount < this.maxConcurrent) {
			return this.grantSlot(signal);
		}
		return new Promise<SlotLease>((resolve, reject) => {
			const waiter: QueuedWaiter = { resolve, reject, signal };
			if (signal) {
				const onAbort = () => {
					const idx = this.queue.indexOf(waiter);
					if (idx >= 0) {
						this.queue.splice(idx, 1);
					}
					reject(new Error("Slot acquisition aborted"));
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.queue.push(waiter);
		});
	}

	/**
	 * Acquire a slot while `boot` (the worker process start) runs, so the worker is warm on grant.
	 * If either fails, the slot is handed back whenever it is granted: a worker that never booted
	 * must not keep a slot, or the scheduler fills up with slots nobody can release.
	 */
	async acquireDuring(boot: Promise<void>, signal?: AbortSignal): Promise<SlotLease> {
		const slot = this.acquire(signal);
		try {
			const [lease] = await Promise.all([slot, boot]);
			return lease;
		} catch (error) {
			void slot.then(
				(lease) => lease.release(),
				() => {},
			);
			throw error;
		}
	}

	private async grantSlot(signal?: AbortSignal): Promise<SlotLease> {
		this.activeCount += 1;
		const slotIndex = ++this.nextSlotId;

		// Stagger back-to-back launches slightly so shared-prefix APC caches warm cleanly on dsgb10.
		if (this.prefillStaggerMs > 0 && this.activeCount > 1) {
			const elapsed = Date.now() - this.lastAcquireAt;
			const waitMs = this.prefillStaggerMs - elapsed;
			if (waitMs > 0) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, waitMs);
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							resolve();
						},
						{ once: true },
					);
				});
			}
		}
		this.lastAcquireAt = Date.now();

		if (signal?.aborted) {
			this.activeCount = Math.max(0, this.activeCount - 1);
			this.drainQueue();
			throw new Error("Slot acquisition aborted");
		}

		let released = false;
		return {
			slotIndex,
			release: () => {
				if (released) return;
				released = true;
				this.activeCount = Math.max(0, this.activeCount - 1);
				this.drainQueue();
			},
		};
	}

	private drainQueue(): void {
		while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
			const waiter = this.queue.shift();
			if (!waiter) break;
			if (waiter.signal && waiter.onAbort) {
				waiter.signal.removeEventListener("abort", waiter.onAbort);
			}
			if (waiter.signal?.aborted) {
				waiter.reject(new Error("Slot acquisition aborted"));
				continue;
			}
			void this.grantSlot(waiter.signal).then(waiter.resolve, waiter.reject);
		}
	}
}
