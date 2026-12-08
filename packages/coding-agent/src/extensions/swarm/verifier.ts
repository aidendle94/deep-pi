/**
 * Two-tier Oracle-First Verification Gate:
 * - Tier 1 (`runOracleVerification`): deterministic shell command execution (tests, typecheck, repro)
 *   recording exact exit code and full stdout/stderr artifact on disk.
 * - Tier 2 (`runObjectiveVerification`): fresh-context adversarial `verifier` worker (`thinking=max`,
 *   read-only, zero worker reasoning trace) judging artifacts and Tier 1 oracle logs against the spec.
 */

import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "../../core/extensions/types.ts";
import type { SubagentManager } from "../subagent/manager.ts";
import type { IsolationTier } from "../subagent/types.ts";
import { redactSecrets } from "./security.ts";
import type { SwarmSubstrate } from "./substrate.ts";
import type { VerificationRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface OracleVerifyInput {
	substrate: SwarmSubstrate;
	cwd: string;
	command: string;
	targetType: "post" | "state" | "worktree" | "run";
	targetId: string;
	verifierAlias?: string;
	timeoutMs?: number;
}

/**
 * Tier 1: Run a deterministic executable oracle in `cwd`, store its full log under `artifacts/`,
 * and persist a structured `verifications` record on the blackboard.
 */
export async function runOracleVerification(input: OracleVerifyInput): Promise<VerificationRecord> {
	const timeoutMs = input.timeoutMs ?? 180_000;
	let exitCode = 0;
	let stdout = "";
	let stderr = "";

	try {
		const res = await execFileAsync("/bin/bash", ["-lc", input.command], {
			cwd: input.cwd,
			timeout: timeoutMs,
			maxBuffer: 10 * 1024 * 1024,
		});
		stdout = res.stdout;
		stderr = res.stderr;
	} catch (error) {
		const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
		exitCode = typeof err.code === "number" ? err.code : 1;
		stdout = typeof err.stdout === "string" ? err.stdout : "";
		stderr = typeof err.stderr === "string" ? err.stderr : (err.message ?? String(error));
	}

	const passed = exitCode === 0;
	const logDir = input.substrate.artifactsDir;
	mkdirSync(logDir, { recursive: true });
	const logName = `oracle-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.log`;
	const evidencePath = join(logDir, logName);
	const rawLog = [
		`$ ${input.command}`,
		`cwd: ${input.cwd}`,
		`exitCode: ${exitCode}`,
		"",
		"--- STDOUT ---",
		stdout,
		"",
		"--- STDERR ---",
		stderr,
	].join("\n");
	writeFileSync(evidencePath, redactSecrets(rawLog).text, "utf-8");

	const tailSource = (passed ? stdout : stderr || stdout).trim();
	const tailLines = tailSource.split("\n").slice(-8).join("\n");
	const summary = [
		`Oracle ${passed ? "PASSED" : "FAILED"} (exit ${exitCode}): \`${input.command}\``,
		tailLines ? `Tail:\n${tailLines.slice(0, 800)}` : "",
		`Log: ${evidencePath}`,
	]
		.filter(Boolean)
		.join("\n");

	return input.substrate.recordVerification({
		targetType: input.targetType,
		targetId: input.targetId,
		tier: "oracle",
		command: input.command,
		exitCode,
		passed,
		evidencePath,
		summary,
		verifierAlias: input.verifierAlias ?? "coordinator",
	});
}

export interface ObjectiveVerifyInput {
	substrate: SwarmSubstrate;
	manager: SubagentManager;
	ctx: ExtensionContext;
	cwd: string;
	objective: string;
	acceptanceCriteria: string[];
	targetType: "post" | "state" | "worktree" | "run";
	targetId: string;
	oracleRecords: VerificationRecord[];
	diffSummary?: string;
	artifactPaths?: string[];
	verifierAlias: string;
	isolation?: IsolationTier;
	signal?: AbortSignal;
}

/**
 * Tier 2: Spawn a fresh-context, read-only adversarial `verifier` worker (`thinking=max`)
 * that judges concrete files, diffs, and Tier 1 oracle logs against the high-level spec.
 */
export async function runObjectiveVerification(input: ObjectiveVerifyInput): Promise<VerificationRecord> {
	const oracleBlock =
		input.oracleRecords.length > 0
			? input.oracleRecords
					.map(
						(rec) =>
							`- ${rec.id} [${rec.passed ? "PASS" : "FAIL"} exit=${rec.exitCode ?? "?"}] \`${rec.command ?? ""}\` (log: ${rec.evidencePath ?? "none"})`,
					)
					.join("\n")
			: "(No Tier 1 oracle records provided — inspect code and run read-only checks yourself.)";

	const prompt = [
		"## High-Level Objective Verification (Fresh Context)",
		`Target: ${input.targetType}:${input.targetId}`,
		`Objective: ${input.objective}`,
		"",
		"### Acceptance Criteria",
		...(input.acceptanceCriteria.length > 0
			? input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`)
			: ["1. Verify full functional correctness against the objective."]),
		"",
		"### Tier 1 Executable Oracle Evidence",
		oracleBlock,
		"",
		...(input.artifactPaths && input.artifactPaths.length > 0
			? ["### Artifact Paths to Inspect", ...input.artifactPaths.map((p) => `- ${p}`), ""]
			: []),
		...(input.diffSummary ? ["### Diff Summary", input.diffSummary.slice(0, 12_000), ""] : []),
		"### Instructions",
		"1. Inspect the actual files and oracle logs on disk — do not trust summaries.",
		"2. Check BOTH low-level correctness and high-level spec satisfaction (catch logic bugs compilers miss).",
		"3. End your response with an exact line: `VERDICT: PASS` or `VERDICT: FAIL`, followed by concrete evidence citations.",
	].join("\n");

	const res = await input.manager.runSingle(
		{
			agent: "verifier",
			task: prompt,
			cwd: input.cwd,
			thinkingLevel: "max",
			workspaceMode: "inherit",
			isolation: input.isolation,
			usageKind: "swarm",
		},
		input.ctx,
		input.signal,
	);

	const output = res.output || res.error || "(verifier produced no output)";
	const verdictMatch = /VERDICT:\s*(PASS|FAIL)\b/i.exec(output);
	const passed = res.status === "completed" && verdictMatch?.[1]?.toUpperCase() === "PASS";

	const logPath = join(input.substrate.artifactsDir, `objective-${Date.now().toString(36)}-${input.verifierAlias}.md`);
	writeFileSync(logPath, redactSecrets(output).text, "utf-8");

	return input.substrate.recordVerification({
		targetType: input.targetType,
		targetId: input.targetId,
		tier: "objective",
		passed,
		evidencePath: logPath,
		summary: `Objective verifier (${input.verifierAlias}): ${passed ? "PASS" : "FAIL"}\n${output.slice(0, 1_200)}`,
		verifierAlias: input.verifierAlias,
	});
}
