/**
 * Built-in Pi provider for the local DeepSeek V4.1 server (http://192.168.50.176:8000).
 *
 * Pre-populates `deepseek-v4.1-flash` with verified DeepSeek V4.1 wire compatibility
 * (`requiresReasoningContentOnAssistantMessages`, `thinkingFormat: "deepseek"`, 1M context)
 * and refreshes live model metadata from `/v1/models` when reachable.
 */

import {
	type ApiKeyCredential,
	type AuthResult,
	isModelType,
	type Model,
	type Provider,
	type ProviderStreamOptions,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import {
	DEEPSEEK_LOCAL_PROVIDER_ID,
	DEFAULT_DEEPSEEK_CONTEXT_WINDOW,
	DEFAULT_DEEPSEEK_MAX_TOKENS,
	DEFAULT_DEEPSEEK_MODEL_ID,
	DeepSeekLocalClient,
	deepSeekInferenceUrl,
	type LocalDeepSeekModelInfo,
	normalizeDeepSeekServerUrl,
	resolveDeepSeekServerUrl,
} from "./client.ts";

/** Build a Pi chat model entry with verified DeepSeek V4.1 local serving compatibility. */
export function buildDeepSeekLocalModel(info: LocalDeepSeekModelInfo, serverUrl: string): Model<"openai-completions"> {
	const contextWindow = info.maxModelLen ?? DEFAULT_DEEPSEEK_CONTEXT_WINDOW;
	const maxTokens = Math.min(DEFAULT_DEEPSEEK_MAX_TOKENS, contextWindow);
	return {
		id: info.id,
		name: info.ownedBy ? `${info.id} (${info.ownedBy})` : info.id,
		api: "openai-completions",
		provider: DEEPSEEK_LOCAL_PROVIDER_ID,
		baseUrl: deepSeekInferenceUrl(serverUrl),
		reasoning: true,
		thinkingLevelMap: {
			off: "off",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: "max",
		},
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
		compat: {
			supportsStore: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			supportsStrictMode: false,
			supportsLongCacheRetention: false,
			maxTokensField: "max_tokens",
			requiresReasoningContentOnAssistantMessages: true,
			thinkingFormat: "deepseek",
		},
	};
}

function defaultModelList(serverUrl: string): Model<"openai-completions">[] {
	return [
		buildDeepSeekLocalModel(
			{
				id: DEFAULT_DEEPSEEK_MODEL_ID,
				ownedBy: "dsgb10",
				maxModelLen: DEFAULT_DEEPSEEK_CONTEXT_WINDOW,
			},
			serverUrl,
		),
	];
}

function resolveConfiguredUrl(credential: ApiKeyCredential | undefined, envUrl: string | undefined): string {
	const fromCred = credential?.env?.PI_DEEPSEEK_BASE_URL;
	if (typeof fromCred === "string" && fromCred.trim().length > 0) {
		return normalizeDeepSeekServerUrl(fromCred);
	}
	if (envUrl && envUrl.trim().length > 0) {
		return normalizeDeepSeekServerUrl(envUrl);
	}
	return resolveDeepSeekServerUrl();
}

export interface DeepSeekLocalProviderController {
	provider: Provider<"openai-completions">;
	setCatalog(models: readonly LocalDeepSeekModelInfo[], serverUrl: string): void;
	getServerUrl(): string;
}

export function createDeepSeekLocalProvider(
	initialServerUrl: string = resolveDeepSeekServerUrl(),
): DeepSeekLocalProviderController {
	let activeServerUrl = normalizeDeepSeekServerUrl(initialServerUrl);
	let models: readonly Model<"openai-completions">[] = defaultModelList(activeServerUrl);

	const setCatalog = (catalog: readonly LocalDeepSeekModelInfo[], serverUrl: string): void => {
		activeServerUrl = normalizeDeepSeekServerUrl(serverUrl);
		models =
			catalog.length > 0
				? catalog.map((info) => buildDeepSeekLocalModel(info, activeServerUrl))
				: defaultModelList(activeServerUrl);
	};

	const provider: Provider<"openai-completions"> = {
		id: DEEPSEEK_LOCAL_PROVIDER_ID,
		name: "DeepSeek V4.1 Local (dsgb10)",
		baseUrl: deepSeekInferenceUrl(activeServerUrl),
		auth: {
			apiKey: {
				name: "Local DeepSeek V4.1 server",
				login: async (interaction): Promise<ApiKeyCredential> => {
					const enteredUrl = await interaction.prompt({
						type: "text",
						message: "DeepSeek V4.1 server URL",
						placeholder: activeServerUrl,
					});
					const serverUrl = normalizeDeepSeekServerUrl(enteredUrl.trim() || activeServerUrl);
					const apiKey = (
						await interaction.prompt({
							type: "secret",
							message: "API key (optional, press Enter for none)",
						})
					).trim();
					const discovered = await new DeepSeekLocalClient(serverUrl, apiKey || undefined).listModels({
						signal: interaction.signal,
					});
					setCatalog(discovered, serverUrl);
					return {
						type: "api_key",
						key: apiKey || undefined,
						env: { PI_DEEPSEEK_BASE_URL: serverUrl },
					};
				},
				// Zero-config on LAN: always reports configured auth against the local DeepSeek V4.1 endpoint.
				check: async ({ credential }) => ({
					type: "api_key",
					source: credential ? "stored credential" : "local deepseek endpoint",
				}),
				resolve: async ({ ctx, credential }): Promise<AuthResult> => {
					const serverUrl = resolveConfiguredUrl(credential, await ctx.env("PI_DEEPSEEK_BASE_URL"));
					activeServerUrl = serverUrl;
					const apiKey = credential?.key ?? (await ctx.env("PI_DEEPSEEK_API_KEY")) ?? "local";
					return {
						auth: { apiKey, baseUrl: deepSeekInferenceUrl(serverUrl) },
						env: { ...credential?.env, PI_DEEPSEEK_BASE_URL: serverUrl },
						source: credential ? "stored credential" : "local deepseek endpoint",
					};
				},
			},
		},
		getModels: () => models,
		getAllModels: () => models,
		refreshModels: async (context: RefreshModelsContext): Promise<void> => {
			if (context.stored) {
				const restored = context.stored.models.filter(
					(model): model is Model<"openai-completions"> =>
						model.provider === DEEPSEEK_LOCAL_PROVIDER_ID &&
						isModelType(model, "chat") &&
						model.api === "openai-completions",
				);
				if (restored.length > 0) {
					const ok = await context.publish({
						update: () => {
							models = restored;
						},
					});
					if (!ok) return;
				}
			}

			if (!context.allowNetwork || context.signal.aborted) return;
			const credential = context.credential?.type === "api_key" ? context.credential : undefined;
			const serverUrl = resolveConfiguredUrl(credential, process.env.PI_DEEPSEEK_BASE_URL);
			const client = new DeepSeekLocalClient(serverUrl, credential?.key ?? process.env.PI_DEEPSEEK_API_KEY);
			try {
				const discovered = await client.listModels({ signal: context.signal });
				if (context.signal.aborted || discovered.length === 0) return;
				const refreshed = discovered.map((info) => buildDeepSeekLocalModel(info, serverUrl));
				activeServerUrl = serverUrl;
				await context.publish({
					persist: { models: refreshed, checkedAt: Date.now() },
					update: () => {
						models = refreshed;
					},
				});
			} catch {
				// Keep the built-in default model catalog if the LAN server is temporarily offline.
			}
		},
		stream: (model, context, options) => stream(model, context, options as ProviderStreamOptions | undefined),
		streamSimple: (model, context, options) => streamSimple(model, context, options),
	};

	return {
		provider,
		setCatalog,
		getServerUrl: () => activeServerUrl,
	};
}
