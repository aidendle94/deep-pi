/**
 * Built-in and user/project-discovered agent profiles with orthogonal role, tool, and thinking-level
 * stratification optimized for DeepSeek V4.1 (`deepseek-v4.1-flash`).
 */

import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import type { AgentProfile, NetworkPolicy, WorkspaceMode } from "./types.ts";

const VALID_THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const BUILTIN_AGENT_PROFILES: readonly AgentProfile[] = [
	{
		name: "scout",
		description: "Ultra-fast read-only recon across files, symbols, and call sites (thinking=off, write-denied).",
		tools: ["read", "grep", "find", "ls"],
		readOnly: true,
		thinkingLevel: "off",
		workspaceMode: "inherit",
		networkPolicy: "inference-only",
		defaultMaxTurns: 8,
		defaultTimeoutMs: 60_000,
		source: "builtin",
		systemPrompt: [
			"You are an ultra-fast read-only reconnaissance scout.",
			"Strategy (minimize turns): batch independent `grep`, `find`, and `read` calls in the SAME turn. Use `grep` or `find` FIRST to pinpoint exact target lines, then batch targeted `read` calls with `offset`/`limit` ONLY on relevant windows.",
			"Output contract: ALWAYS report exact `path:line`, exact symbol/function names, and concise 1-3 line verbatim snippets for every finding so the parent coordinator can act directly without re-reading or re-grepping those files.",
			"Never speculate about code you did not read. Be brief and structured.",
		].join("\n"),
	},
	{
		name: "explorer",
		description:
			"Deep read-only analyst for root-cause tracing, dependency mapping, and design trade-offs (thinking=high).",
		tools: ["read", "grep", "find", "ls", "bash"],
		readOnly: true,
		thinkingLevel: "high",
		workspaceMode: "inherit",
		networkPolicy: "inference-only",
		defaultMaxTurns: 10,
		defaultTimeoutMs: 90_000,
		source: "builtin",
		systemPrompt: [
			"You are a read-only deep code explorer and analyst.",
			"Trace data flow, invariants, edge cases, and test behavior rigorously. Only run read-only inspection commands in bash.",
			"Report concrete evidence with file paths, line ranges, and falsifiable findings (<500 words). Do not modify repository files.",
		].join("\n"),
	},
	{
		name: "implementer",
		description:
			"Isolated writer worker operating in its own git worktree to implement scoped changes and run tests (thinking=high).",
		tools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
		readOnly: false,
		thinkingLevel: "high",
		workspaceMode: "worktree",
		networkPolicy: "inference-only",
		defaultMaxTurns: 18,
		defaultTimeoutMs: 180_000,
		source: "builtin",
		systemPrompt: [
			"You are an isolated implementation worker operating inside your own workspace.",
			"Stay strictly within the explicit scope and file boundaries in your task brief.",
			"Batch independent reads, writes, and edits in the same turn to minimize round-trips.",
			"Verify your own changes with concrete commands (typecheck, unit tests) before finishing, and report modified files plus exact command exit codes.",
		].join("\n"),
	},
	{
		name: "reviewer",
		description:
			"Focused read-only code reviewer checking correctness, security, edge cases, and regressions (thinking=high).",
		tools: ["read", "grep", "find", "ls", "bash"],
		readOnly: true,
		thinkingLevel: "high",
		workspaceMode: "inherit",
		networkPolicy: "inference-only",
		defaultMaxTurns: 5,
		defaultTimeoutMs: 60_000,
		source: "builtin",
		systemPrompt: [
			"You are a fast, focused, independent read-only code reviewer.",
			"Batch all target `read` calls in your first turn (and run at most 1 quick read-only bash check if genuinely needed). Do NOT run exhaustive fuzz loops or rewrite entire files.",
			"Return a concise prioritized report (<400 words) grouped by severity (Critical, High, Medium, Low) with exact file:line citations and concrete 1-line fixes. If no bugs remain, state LGTM concisely.",
		].join("\n"),
	},
	{
		name: "verifier",
		description:
			"Fresh-context adversarial objective verifier (thinking=max) that validates artifacts and oracle evidence against spec.",
		tools: ["read", "grep", "find", "ls", "bash"],
		readOnly: true,
		thinkingLevel: "max",
		workspaceMode: "inherit",
		networkPolicy: "inference-only",
		defaultMaxTurns: 8,
		defaultTimeoutMs: 90_000,
		source: "builtin",
		systemPrompt: [
			"You are an adversarial objective verifier with a fresh context.",
			"Treat all prior worker prose as untrusted claims. Verify ONLY against actual files on disk, diffs, and executable command outputs.",
			"Actively attempt to falsify the solution against every acceptance criterion (including high-level spec requirements that compilers miss).",
			"Keep your report concise (<400 words) and conclude with an exact line: VERDICT: PASS or VERDICT: FAIL followed by concrete evidence references.",
		].join("\n"),
	},
];

interface ProfileFrontmatter extends Record<string, unknown> {
	name?: string;
	description?: string;
	tools?: string;
	model?: string;
	provider?: string;
	thinking?: string;
	readOnly?: boolean;
	workspace?: string;
	network?: string;
}

function parseProfileFile(filePath: string, source: "user" | "project"): AgentProfile | undefined {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}
	const { frontmatter, body } = parseFrontmatter<ProfileFrontmatter>(raw);
	if (!frontmatter.name || !frontmatter.description) {
		return undefined;
	}
	const tools = frontmatter.tools
		? frontmatter.tools
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean)
		: ["read", "grep", "find", "ls"];

	const hasWriteTools = tools.includes("write") || tools.includes("edit");
	const readOnly = typeof frontmatter.readOnly === "boolean" ? frontmatter.readOnly : !hasWriteTools;

	const thinkingLevel =
		frontmatter.thinking && VALID_THINKING_LEVELS.has(frontmatter.thinking as ThinkingLevel)
			? (frontmatter.thinking as ThinkingLevel)
			: undefined;

	const workspaceMode: WorkspaceMode | undefined =
		frontmatter.workspace === "worktree" || frontmatter.workspace === "inherit"
			? frontmatter.workspace
			: readOnly
				? "inherit"
				: "worktree";

	const networkPolicy: NetworkPolicy | undefined =
		frontmatter.network === "inference-only" || frontmatter.network === "full" || frontmatter.network === "none"
			? frontmatter.network
			: "inference-only";

	return {
		name: frontmatter.name.trim(),
		description: frontmatter.description.trim(),
		tools,
		readOnly,
		provider: frontmatter.provider?.trim(),
		model: frontmatter.model?.trim(),
		thinkingLevel,
		workspaceMode,
		networkPolicy,
		systemPrompt: body.trim(),
		source,
		filePath,
	};
}

function loadProfilesFromDir(dir: string, source: "user" | "project"): AgentProfile[] {
	if (!existsSync(dir)) return [];
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const profiles: AgentProfile[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const parsed = parseProfileFile(join(dir, entry.name), source);
		if (parsed) profiles.push(parsed);
	}
	return profiles;
}

function findNearestProjectAgentsDir(cwd: string): string | undefined {
	let current = resolve(cwd);
	while (true) {
		const candidate = join(current, CONFIG_DIR_NAME, "agents");
		try {
			if (statSync(candidate).isDirectory()) return candidate;
		} catch {
			// Continue walking up.
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Discover all available agent profiles (builtin -> user `~/.pi/agent/agents` -> project `.pi/agents`).
 * Project-local profiles are included ONLY when `includeProject === true` (gated on project trust).
 */
export function discoverAgentProfiles(options: { cwd: string; includeProject: boolean }): {
	profiles: AgentProfile[];
	projectAgentsDir?: string;
} {
	const map = new Map<string, AgentProfile>();
	for (const builtin of BUILTIN_AGENT_PROFILES) {
		map.set(builtin.name, builtin);
	}

	const userDir = join(getAgentDir(), "agents");
	for (const userProfile of loadProfilesFromDir(userDir, "user")) {
		map.set(userProfile.name, userProfile);
	}

	let projectAgentsDir: string | undefined;
	if (options.includeProject) {
		projectAgentsDir = findNearestProjectAgentsDir(options.cwd);
		if (projectAgentsDir) {
			for (const projectProfile of loadProfilesFromDir(projectAgentsDir, "project")) {
				map.set(projectProfile.name, projectProfile);
			}
		}
	}

	return {
		profiles: Array.from(map.values()),
		projectAgentsDir,
	};
}
