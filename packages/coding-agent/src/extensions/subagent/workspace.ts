/**
 * Workspace isolation manager supporting:
 * - `worktree`: isolated git worktree + branch per writer worker, with diff/merge/cleanup operations
 * - `inherit`: shared repository working directory (write-denied for scouts; lease-guarded for swarm writers)
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { WorkspaceMode } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface PreparedWorkspace {
	mode: WorkspaceMode;
	cwd: string;
	repoRoot: string;
	worktreePath?: string;
	branchName?: string;
	baseCommit?: string;
}

export interface WorktreeDiffSummary {
	branchName: string;
	baseCommit: string;
	changedFiles: string[];
	stat: string;
	patch: string;
	uncommittedCount: number;
}

export type WorktreeMergeResult =
	| { kind: "merged"; branchName: string; commitHash: string; fastForward: boolean }
	| { kind: "conflict"; branchName: string; message: string; conflictingFiles: string[] }
	| { kind: "noop"; branchName: string; reason: string };

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync("git", args, {
		cwd,
		maxBuffer: 10 * 1024 * 1024,
	});
	return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

/** Fast zero-subprocess upward `.git` lookup for `inherit` mode. */
function findGitRootSync(cwd: string): string | undefined {
	let current = resolve(cwd);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** Return the git repository root for `cwd`, or `undefined` if `cwd` is not inside a git work tree. */
export async function detectGitRepoRoot(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
		return stdout || undefined;
	} catch {
		return undefined;
	}
}

/** Resolve git root and HEAD commit in a single subprocess. */
async function detectGitRootAndHead(cwd: string): Promise<{ repoRoot: string; baseCommit: string } | undefined> {
	try {
		const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel", "HEAD"]);
		const lines = stdout.split("\n");
		if (lines.length >= 2 && lines[0] && lines[1]) {
			return { repoRoot: lines[0], baseCommit: lines[1] };
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Sanitize an identifier for safe use in git branch names and filesystem paths. */
function safeSegment(raw: string): string {
	const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "worker";
}

/**
 * Prepare a worker's workspace.
 * If `mode === "worktree"` and `cwd` is inside a git repo, creates a dedicated worktree and branch.
 * Falls back to `inherit` if `cwd` is not a git repo (returning `mode: "inherit"` explicitly).
 */
export async function prepareWorkerWorkspace(options: {
	mode: WorkspaceMode;
	baseCwd: string;
	runId: string;
	workerId: string;
	worktreeBaseDir: string;
}): Promise<PreparedWorkspace> {
	const resolvedCwd = resolve(options.baseCwd);
	if (options.mode === "inherit") {
		const repoRoot = findGitRootSync(resolvedCwd) ?? resolvedCwd;
		return { mode: "inherit", cwd: resolvedCwd, repoRoot };
	}

	const gitInfo = await detectGitRootAndHead(resolvedCwd);
	if (!gitInfo) {
		return { mode: "inherit", cwd: resolvedCwd, repoRoot: resolvedCwd };
	}

	const { repoRoot, baseCommit } = gitInfo;
	const safeRun = safeSegment(options.runId);
	const safeWorker = safeSegment(options.workerId);
	const branchName = `pi-worker/${safeRun}/${safeWorker}`;
	const worktreePath = join(resolve(options.worktreeBaseDir), safeWorker);

	mkdirSync(resolve(options.worktreeBaseDir), { recursive: true });
	if (existsSync(worktreePath)) {
		try {
			await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
		} catch {
			rmSync(worktreePath, { recursive: true, force: true });
		}
	}

	try {
		await runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseCommit]);
	} catch {
		// Retry once after clearing any stale branch from an aborted run with the same id.
		try {
			await runGit(repoRoot, ["branch", "-D", branchName]);
		} catch {
			// Branch did not exist; rethrow original worktree error via retry.
		}
		await runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseCommit]);
	}
	return {
		mode: "worktree",
		cwd: worktreePath,
		repoRoot,
		worktreePath,
		branchName,
		baseCommit,
	};
}

/** Stage and commit any dirty files inside a worker's worktree so diffs/merges capture all edits. */
export async function snapshotWorktreeChanges(workspace: PreparedWorkspace, commitMessage: string): Promise<boolean> {
	if (workspace.mode !== "worktree" || !workspace.worktreePath) return false;
	const { stdout: status } = await runGit(workspace.worktreePath, ["status", "--porcelain"]);
	if (!status) return false;
	await runGit(workspace.worktreePath, ["add", "-A"]);
	await runGit(workspace.worktreePath, [
		"-c",
		"user.name=Pi Worker",
		"-c",
		"user.email=pi-worker@local",
		"commit",
		"--no-verify",
		"-m",
		commitMessage,
	]);
	return true;
}

/** Compute diff summary between a worker's worktree branch and its base commit. */
export async function diffWorkerWorktree(workspace: PreparedWorkspace): Promise<WorktreeDiffSummary> {
	if (workspace.mode !== "worktree" || !workspace.worktreePath || !workspace.branchName || !workspace.baseCommit) {
		throw new Error("Workspace is not a git worktree");
	}
	const [{ stdout: porcelain }, { stdout: names }, { stdout: stat }, { stdout: patch }] = await Promise.all([
		runGit(workspace.worktreePath, ["status", "--porcelain"]),
		runGit(workspace.worktreePath, ["diff", "--name-only", workspace.baseCommit]),
		runGit(workspace.worktreePath, ["diff", "--stat", workspace.baseCommit]),
		runGit(workspace.worktreePath, ["diff", workspace.baseCommit]),
	]);
	const uncommittedCount = porcelain ? porcelain.split("\n").filter(Boolean).length : 0;

	return {
		branchName: workspace.branchName,
		baseCommit: workspace.baseCommit,
		changedFiles: names ? names.split("\n").filter(Boolean) : [],
		stat,
		patch,
		uncommittedCount,
	};
}

/** Merge a worker's worktree branch cleanly into the parent repo's current branch. */
export async function mergeWorkerWorktree(
	workspace: PreparedWorkspace,
	options: { commitMessage?: string } = {},
): Promise<WorktreeMergeResult> {
	if (workspace.mode !== "worktree" || !workspace.worktreePath || !workspace.branchName || !workspace.baseCommit) {
		throw new Error("Workspace is not a git worktree");
	}

	await snapshotWorktreeChanges(
		workspace,
		options.commitMessage ?? `chore(worker): snapshot changes from ${workspace.branchName}`,
	);

	const { stdout: workerHead } = await runGit(workspace.worktreePath, ["rev-parse", "HEAD"]);
	if (workerHead === workspace.baseCommit) {
		return { kind: "noop", branchName: workspace.branchName, reason: "No changes to merge" };
	}

	// Attempt fast-forward first; fall back to standard merge commit.
	try {
		await runGit(workspace.repoRoot, ["merge", "--ff-only", workspace.branchName]);
		const { stdout: mergedHead } = await runGit(workspace.repoRoot, ["rev-parse", "HEAD"]);
		return { kind: "merged", branchName: workspace.branchName, commitHash: mergedHead, fastForward: true };
	} catch {
		// Fast-forward not possible; try 3-way merge.
	}

	try {
		await runGit(workspace.repoRoot, [
			"-c",
			"user.name=Pi Coordinator",
			"-c",
			"user.email=pi-coordinator@local",
			"merge",
			"--no-edit",
			workspace.branchName,
		]);
		const { stdout: mergedHead } = await runGit(workspace.repoRoot, ["rev-parse", "HEAD"]);
		return { kind: "merged", branchName: workspace.branchName, commitHash: mergedHead, fastForward: false };
	} catch (error) {
		let conflictingFiles: string[] = [];
		try {
			const { stdout } = await runGit(workspace.repoRoot, ["diff", "--name-only", "--diff-filter=U"]);
			conflictingFiles = stdout ? stdout.split("\n").filter(Boolean) : [];
		} catch {
			// Ignore secondary error.
		}
		try {
			await runGit(workspace.repoRoot, ["merge", "--abort"]);
		} catch {
			// Nothing to abort.
		}
		return {
			kind: "conflict",
			branchName: workspace.branchName,
			message: error instanceof Error ? error.message : String(error),
			conflictingFiles,
		};
	}
}

/** Remove a worker's git worktree and optionally delete its branch. */
export async function cleanupWorkerWorktree(
	workspace: PreparedWorkspace,
	options: { deleteBranch?: boolean } = {},
): Promise<void> {
	if (workspace.mode !== "worktree" || !workspace.worktreePath) return;
	try {
		await runGit(workspace.repoRoot, ["worktree", "remove", "--force", workspace.worktreePath]);
	} catch {
		rmSync(workspace.worktreePath, { recursive: true, force: true });
		try {
			await runGit(workspace.repoRoot, ["worktree", "prune"]);
		} catch {
			// Ignore prune failure.
		}
	}
	if (options.deleteBranch && workspace.branchName) {
		try {
			await runGit(workspace.repoRoot, ["branch", "-D", workspace.branchName]);
		} catch {
			// Branch already removed or checked out elsewhere.
		}
	}
}
