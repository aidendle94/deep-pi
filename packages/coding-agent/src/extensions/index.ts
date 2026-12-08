import type { InlineExtension } from "../core/extensions/types.ts";
import bgTasksExtension from "./bg-tasks/index.ts";
import codemodeExtension from "./codemode/index.ts";
import deepSeekLocalExtension from "./deepseek-local/index.ts";
import llamaExtension from "./llama/index.ts";
import mcpExtension from "./mcp/index.ts";
import subagentExtension from "./subagent/index.ts";
import swarmExtension from "./swarm/index.ts";
import swarmWorkerExtension from "./swarm/worker-extension.ts";
import toolSearchExtension from "./tool-search/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "deepseek-local", factory: deepSeekLocalExtension, replaceable: true, builtin: true },
	{ name: "bg-tasks", factory: bgTasksExtension, replaceable: true, builtin: true },
	{ name: "subagent", factory: subagentExtension, replaceable: true, builtin: true },
	{ name: "swarm", factory: swarmExtension, replaceable: true, builtin: true },
	{ name: "swarm-worker", factory: swarmWorkerExtension, builtin: true },
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
];
