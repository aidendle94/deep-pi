import { describe, expect, test } from "vitest";
import {
	buildDeepSeekLocalModel,
	createDeepSeekLocalProvider,
	DEEPSEEK_LOCAL_PROVIDER_ID,
	DEFAULT_DEEPSEEK_CONTEXT_WINDOW,
	DEFAULT_DEEPSEEK_MODEL_ID,
	DEFAULT_DEEPSEEK_SERVER_URL,
	DeepSeekLocalClient,
	deepSeekInferenceUrl,
	normalizeDeepSeekServerUrl,
	parseDeepSeekEndpointAddress,
} from "../src/extensions/deepseek-local/index.ts";

describe("deepseek-local provider & client", () => {
	test("normalizes server URLs and extracts host/port for sandbox rules", () => {
		expect(normalizeDeepSeekServerUrl("http://192.168.50.176:8000/")).toBe("http://192.168.50.176:8000");
		expect(normalizeDeepSeekServerUrl("http://192.168.50.176:8000/v1/")).toBe("http://192.168.50.176:8000");
		expect(deepSeekInferenceUrl(DEFAULT_DEEPSEEK_SERVER_URL)).toBe("http://192.168.50.176:8000/v1");

		const parsed = parseDeepSeekEndpointAddress("http://192.168.50.176:8000/v1");
		expect(parsed).toEqual({
			baseUrl: "http://192.168.50.176:8000",
			apiBaseUrl: "http://192.168.50.176:8000/v1",
			host: "192.168.50.176",
			port: 8000,
			protocol: "http:",
		});
	});

	test("builds DeepSeek V4.1 model metadata with required reasoning compat flags", () => {
		const model = buildDeepSeekLocalModel(
			{ id: DEFAULT_DEEPSEEK_MODEL_ID, ownedBy: "dsgb10", maxModelLen: 1_048_576 },
			DEFAULT_DEEPSEEK_SERVER_URL,
		);
		expect(model.provider).toBe(DEEPSEEK_LOCAL_PROVIDER_ID);
		expect(model.id).toBe("deepseek-v4.1-flash");
		expect(model.contextWindow).toBe(DEFAULT_DEEPSEEK_CONTEXT_WINDOW);
		expect(model.reasoning).toBe(true);
		expect(model.compat?.requiresReasoningContentOnAssistantMessages).toBe(true);
		expect(model.compat?.thinkingFormat).toBe("deepseek");
		expect(model.compat?.maxTokensField).toBe("max_tokens");
		expect(model.compat?.supportsLongCacheRetention).toBe(false);
		expect(model.thinkingLevelMap?.off).toBe("off");
		expect(model.thinkingLevelMap?.high).toBe("high");
		expect(model.thinkingLevelMap?.max).toBe("max");
	});

	test("discovers models from an OpenAI-compatible /v1/models endpoint", async () => {
		const fakeFetch: typeof fetch = async (input) => {
			expect(String(input)).toBe("http://192.168.50.176:8000/v1/models");
			return new Response(
				JSON.stringify({
					object: "list",
					data: [{ id: "deepseek-v4.1-flash", owned_by: "dsgb10", max_model_len: 1_048_576 }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const client = new DeepSeekLocalClient(DEFAULT_DEEPSEEK_SERVER_URL, undefined, fakeFetch);
		const health = await client.checkHealth();
		expect(health.kind).toBe("ok");
		if (health.kind === "ok") {
			expect(health.models).toEqual([{ id: "deepseek-v4.1-flash", ownedBy: "dsgb10", maxModelLen: 1_048_576 }]);
		}

		const controller = createDeepSeekLocalProvider(DEFAULT_DEEPSEEK_SERVER_URL);
		expect(controller.provider.getModels()).toHaveLength(1);
		expect(controller.provider.getModels()[0]?.id).toBe("deepseek-v4.1-flash");
		const resolved = await controller.provider.auth?.apiKey?.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false },
			credential: undefined,
			signal: AbortSignal.timeout(5_000),
		});
		expect(resolved?.auth.baseUrl).toBe("http://192.168.50.176:8000/v1");
	});
});
