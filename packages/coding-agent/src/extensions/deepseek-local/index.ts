/**
 * Built-in extension registering the local DeepSeek V4.1 provider (`http://192.168.50.176:8000`)
 * and the `/ds` health/status command.
 */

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

export default function deepSeekLocalExtension(pi: ExtensionAPI): void {
	const controller = createDeepSeekLocalProvider();
	pi.registerProvider(controller.provider);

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
