/**
 * Built-in extension registering the local DeepSeek V4.1 provider (`http://192.168.50.176:8000`),
 * stale tool-result image pruning (to protect KV cache and `--max-image-rows-in-flight` limits),
 * and the `/ds` health/status command.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { DEEPSEEK_LOCAL_PROVIDER_ID, DeepSeekLocalClient, resolveDeepSeekServerUrl } from "./client.ts";
import { createDeepSeekLocalProvider } from "./provider.ts";

export {
	DEEPSEEK_LOCAL_PROVIDER_ID,
	DEFAULT_DEEPSEEK_CONTEXT_WINDOW,
	DEFAULT_DEEPSEEK_MAX_TOKENS,
	DEFAULT_DEEPSEEK_MODEL_ID,
	DEFAULT_DEEPSEEK_SERVER_URL,
	type DeepSeekEndpointAddress,
	type DeepSeekHealthResult,
	DeepSeekLocalClient,
	deepSeekInferenceUrl,
	type LocalDeepSeekModelInfo,
	normalizeDeepSeekServerUrl,
	parseDeepSeekEndpointAddress,
	resolveDeepSeekServerUrl,
} from "./client.ts";
export {
	buildDeepSeekLocalModel,
	createDeepSeekLocalProvider,
	type DeepSeekLocalProviderController,
} from "./provider.ts";

export const DEFAULT_MAX_RETAINED_TOOL_IMAGES = 4;
const PRUNED_IMAGE_PLACEHOLDER = "[earlier image omitted to preserve context and KV cache; re-read if needed]";

function resolveMaxRetainedToolImages(): number {
	const raw = process.env.PI_MAX_RETAINED_IMAGES;
	if (!raw) return DEFAULT_MAX_RETAINED_TOOL_IMAGES;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_RETAINED_TOOL_IMAGES;
}

/**
 * Strip `image` blocks from `toolResult` messages once the model has already seen them so text-only
 * follow-up turns stay 100% text-only and hit APC prefix caching (<0.15s) instead of cold-prefilling
 * because of stale images in history (and never exhaust `--max-image-rows-in-flight`).
 *
 * Keeps at most `maxRetainedImages` images ONLY inside the trailing unread `toolResult` batch at the
 * end of `messages` (after the latest non-`toolResult` message). Every earlier `toolResult` image
 * is replaced with a compact text placeholder. Returns `undefined` when nothing changes.
 */
export function pruneStaleToolImages(
	messages: readonly AgentMessage[],
	maxRetainedImages = DEFAULT_MAX_RETAINED_TOOL_IMAGES,
): AgentMessage[] | undefined {
	let lastNonToolIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role !== "toolResult") {
			lastNonToolIdx = i;
			break;
		}
	}

	let keptInTrailingBatch = 0;
	let mutated = false;
	const replacements = new Map<number, AgentMessage>();

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "toolResult") continue;
		const content = msg.content;
		let hasImage = false;
		for (const part of content) {
			if (part.type === "image") {
				hasImage = true;
				break;
			}
		}
		if (!hasImage) continue;

		const inTrailingUnreadBatch = i > lastNonToolIdx;
		let msgChanged = false;
		// Walk content from last to first so when a single toolResult holds multiple images, the latest survive.
		const nextContent = [...content];
		for (let j = nextContent.length - 1; j >= 0; j--) {
			if (nextContent[j]?.type !== "image") continue;
			if (inTrailingUnreadBatch && keptInTrailingBatch < maxRetainedImages) {
				keptInTrailingBatch++;
			} else {
				nextContent[j] = { type: "text", text: PRUNED_IMAGE_PLACEHOLDER };
				msgChanged = true;
			}
		}
		if (msgChanged) {
			mutated = true;
			replacements.set(i, { ...msg, content: nextContent });
		}
	}

	if (!mutated) return undefined;
	return messages.map((msg, idx) => replacements.get(idx) ?? msg);
}

export default function deepSeekLocalExtension(pi: ExtensionAPI): void {
	const controller = createDeepSeekLocalProvider();
	pi.registerProvider(controller.provider);

	pi.on("context", (event) => {
		const pruned = pruneStaleToolImages(event.messages, resolveMaxRetainedToolImages());
		return pruned ? { messages: pruned } : undefined;
	});

	pi.registerCommand("ds", {
		description: "Check local DeepSeek V4.1 server status and refresh its model catalog",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const serverUrl =
				trimmed.startsWith("http://") || trimmed.startsWith("https://") ? trimmed : resolveDeepSeekServerUrl();
			const client = new DeepSeekLocalClient(serverUrl);
			const health = await client.checkHealth({ signal: AbortSignal.timeout(5_000) });
			if (health.kind === "unreachable") {
				ctx.ui.notify(`DeepSeek local server unreachable (${health.endpoint.baseUrl}): ${health.error}`, "error");
				return;
			}
			controller.setCatalog(health.models, health.endpoint.baseUrl);
			await ctx.modelRegistry.refresh({
				providers: [DEEPSEEK_LOCAL_PROVIDER_ID],
				allowNetwork: true,
				signal: AbortSignal.timeout(5_000),
			});
			const summary = health.models
				.map((m) => `${m.id} (${m.maxModelLen ? `${Math.round(m.maxModelLen / 1024)}k ctx` : "unknown ctx"})`)
				.join(", ");
			ctx.ui.notify(
				`DeepSeek V4.1 OK at ${health.endpoint.baseUrl} (${health.latencyMs}ms): ${summary || "no models"}`,
				"info",
			);
		},
	});
}
