import type { AgentMessage } from "@earendil-works/pi-agent-core";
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
	pruneStaleToolImages,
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
		expect(model.input).toEqual(["text", "image"]);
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

	test("prunes stale tool-result images from earlier turns and caps active-turn screenshots", () => {
		const imgResult = (id: string, label: string): AgentMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [
				{ type: "text", text: `Read ${label}` },
				{ type: "image", data: `base64-${label}`, mimeType: "image/png" },
			],
			isError: false,
			timestamp: 1,
		});
		const userMsg = (text: string): AgentMessage => ({
			role: "user",
			content: [{ type: "text", text }],
			timestamp: 1,
		});

		// Within cap in the active turn -> returns undefined (no allocation).
		const small: AgentMessage[] = [userMsg("check page"), imgResult("c1", "a.png"), imgResult("c2", "b.png")];
		expect(pruneStaleToolImages(small, 2)).toBeUndefined();

		// Earlier user turn screenshots are stripped; active turn keeps only the newest 2.
		const messages: AgentMessage[] = [
			userMsg("turn 1"),
			imgResult("c1", "old-1.png"),
			imgResult("c2", "old-2.png"),
			userMsg("turn 2"),
			imgResult("c3", "active-1.png"),
			imgResult("c4", "active-2.png"),
			imgResult("c5", "active-3.png"),
		];
		const pruned = pruneStaleToolImages(messages, 2);
		expect(pruned).toBeDefined();
		if (!pruned) return;

		const hasImage = (m: AgentMessage) => m.role === "toolResult" && m.content.some((part) => part.type === "image");
		expect(hasImage(pruned[1]!)).toBe(false);
		expect(hasImage(pruned[2]!)).toBe(false);
		expect(hasImage(pruned[4]!)).toBe(false);
		expect(hasImage(pruned[5]!)).toBe(true);
		expect(hasImage(pruned[6]!)).toBe(true);
		// Original messages are untouched.
		expect(hasImage(messages[1]!)).toBe(true);
	});
});
