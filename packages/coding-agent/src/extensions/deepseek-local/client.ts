/**
 * HTTP client and endpoint configuration for the local DeepSeek V4.1 server (default: http://192.168.50.176:8000).
 */

export const DEEPSEEK_LOCAL_PROVIDER_ID = "deepseek-local";
export const DEFAULT_DEEPSEEK_SERVER_URL = "http://192.168.50.176:8000";
export const DEFAULT_DEEPSEEK_MODEL_ID = "deepseek-v4.1-flash";
export const DEFAULT_DEEPSEEK_CONTEXT_WINDOW = 1_048_576;
export const DEFAULT_DEEPSEEK_MAX_TOKENS = 131_072;

export interface LocalDeepSeekModelInfo {
	id: string;
	ownedBy?: string;
	maxModelLen?: number;
}

export interface DeepSeekEndpointAddress {
	baseUrl: string;
	apiBaseUrl: string;
	host: string;
	port: number;
	protocol: "http:" | "https:";
}

export type DeepSeekHealthResult =
	| { kind: "ok"; endpoint: DeepSeekEndpointAddress; models: LocalDeepSeekModelInfo[]; latencyMs: number }
	| { kind: "unreachable"; endpoint: DeepSeekEndpointAddress; error: string };

/** Strip trailing slashes and any trailing `/v1` so we can form consistent endpoints. */
export function normalizeDeepSeekServerUrl(raw: string): string {
	let trimmed = raw.trim();
	while (trimmed.endsWith("/")) {
		trimmed = trimmed.slice(0, -1);
	}
	if (trimmed.endsWith("/v1")) {
		trimmed = trimmed.slice(0, -3);
	}
	return trimmed || DEFAULT_DEEPSEEK_SERVER_URL;
}

/** Return the OpenAI-compatible `/v1` base URL for inference requests. */
export function deepSeekInferenceUrl(serverUrl: string): string {
	return `${normalizeDeepSeekServerUrl(serverUrl)}/v1`;
}

/** Resolve the active local DeepSeek server URL from environment or default. */
export function resolveDeepSeekServerUrl(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_DEEPSEEK_BASE_URL?.trim();
	return normalizeDeepSeekServerUrl(configured || DEFAULT_DEEPSEEK_SERVER_URL);
}

/** Parse host, port, and protocol from a server URL for network-locked sandbox policies. */
export function parseDeepSeekEndpointAddress(serverUrl: string = resolveDeepSeekServerUrl()): DeepSeekEndpointAddress {
	const normalized = normalizeDeepSeekServerUrl(serverUrl);
	const parsed = new URL(normalized);
	const protocol: "http:" | "https:" = parsed.protocol === "https:" ? "https:" : "http:";
	const defaultPort = protocol === "https:" ? 443 : 80;
	const port = parsed.port ? Number(parsed.port) : defaultPort;
	return {
		baseUrl: normalized,
		apiBaseUrl: deepSeekInferenceUrl(normalized),
		host: parsed.hostname,
		port: Number.isSafeInteger(port) && port > 0 ? port : defaultPort,
		protocol,
	};
}

function isModelRecord(value: unknown): value is { id: string; owned_by?: unknown; max_model_len?: unknown } {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { id?: unknown };
	return typeof candidate.id === "string" && candidate.id.length > 0;
}

export class DeepSeekLocalClient {
	readonly serverUrl: string;
	readonly apiKey: string | undefined;
	private readonly fetchFn: typeof fetch;

	constructor(serverUrl: string = resolveDeepSeekServerUrl(), apiKey?: string, fetchFn: typeof fetch = fetch) {
		this.serverUrl = normalizeDeepSeekServerUrl(serverUrl);
		this.apiKey = apiKey;
		this.fetchFn = fetchFn;
	}

	/** Fetch `/v1/models` from the local DeepSeek V4.1 server. */
	async listModels(options: { signal?: AbortSignal } = {}): Promise<LocalDeepSeekModelInfo[]> {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (this.apiKey) {
			headers.Authorization = `Bearer ${this.apiKey}`;
		}
		const response = await this.fetchFn(`${deepSeekInferenceUrl(this.serverUrl)}/models`, {
			method: "GET",
			headers,
			signal: options.signal ?? AbortSignal.timeout(5_000),
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} from ${this.serverUrl}/v1/models`);
		}
		const payload: unknown = await response.json();
		if (typeof payload !== "object" || payload === null) {
			return [];
		}
		const data = (payload as { data?: unknown }).data;
		if (!Array.isArray(data)) {
			return [];
		}
		const models: LocalDeepSeekModelInfo[] = [];
		for (const item of data) {
			if (!isModelRecord(item)) continue;
			const maxModelLen =
				typeof item.max_model_len === "number" && Number.isSafeInteger(item.max_model_len) && item.max_model_len > 0
					? item.max_model_len
					: undefined;
			models.push({
				id: item.id,
				ownedBy: typeof item.owned_by === "string" ? item.owned_by : undefined,
				maxModelLen,
			});
		}
		return models;
	}

	/** Check whether the server is reachable and return discovered models with latency. */
	async checkHealth(options: { signal?: AbortSignal } = {}): Promise<DeepSeekHealthResult> {
		const endpoint = parseDeepSeekEndpointAddress(this.serverUrl);
		const startedAt = Date.now();
		try {
			const models = await this.listModels(options);
			return {
				kind: "ok",
				endpoint,
				models,
				latencyMs: Math.max(0, Date.now() - startedAt),
			};
		} catch (error) {
			return {
				kind: "unreachable",
				endpoint,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
}
