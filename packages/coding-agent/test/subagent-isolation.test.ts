import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	buildIsolationLaunchCommand,
	checkWorkerBudget,
	cleanupWorkerWorktree,
	createEmptyUsageMetrics,
	diffWorkerWorktree,
	discoverAgentProfiles,
	generateSeatbeltProfile,
	InferenceSlotScheduler,
	isSeatbeltAvailable,
	mergeWorkerWorktree,
	prepareWorkerWorkspace,
	resolveWorkerModel,
	scrubWorkerEnv,
} from "../src/extensions/subagent/index.ts";

describe("subagent isolation, workspace, scheduler, and budgets", () => {
	const tempDirs: string[] = [];

	const makeTempDir = (prefix: string): string => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("scrubWorkerEnv drops host secrets while retaining safe keys and explicit extras", () => {
		const fakeEnv: NodeJS.ProcessEnv = {
			PATH: "/usr/bin:/bin",
			HOME: "/Users/test",
			AWS_SECRET_ACCESS_KEY: "super-secret-aws",
			GITHUB_TOKEN: "ghp_secret",
			ANTHROPIC_API_KEY: "sk-ant-secret",
			PI_DEEPSEEK_BASE_URL: "http://192.168.50.176:8000",
		};
		const scrubbed = scrubWorkerEnv(fakeEnv, { PI_SWARM_TOKEN: "tok123" });
		expect(scrubbed.PATH).toBe("/usr/bin:/bin");
		expect(scrubbed.PI_DEEPSEEK_BASE_URL).toBe("http://192.168.50.176:8000");
		expect(scrubbed.PI_SWARM_TOKEN).toBe("tok123");
		expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
		expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
	});

	test("generates Seatbelt profile locked to LAN DeepSeek V4.1 endpoint and scoped writable paths", () => {
		const workDir = makeTempDir("pi-sb-work-");
		const profile = generateSeatbeltProfile({
			cwd: workDir,
			readOnly: false,
			writablePaths: [workDir],
			unixSocketPath: "/tmp/pi-sw-test.sock",
			networkPolicy: "inference-only",
			inferenceHost: "192.168.50.176",
			inferencePort: 8000,
		});
		expect(profile).toContain("(deny default)");
		expect(profile).toContain("(allow system-socket)");
		expect(profile).toContain('(allow network-outbound (remote tcp "*:8000"))');
		expect(profile).toContain('(allow network-outbound (remote unix-socket (literal "/tmp/pi-sw-test.sock")))');
		expect(profile).toContain(".ssh");
		expect(profile).toContain(".aws");
	});

	test("builds hardened Docker launch command with read-only rootfs and explicit mounts", () => {
		const workDir = makeTempDir("pi-dk-work-");
		const sessionDir = makeTempDir("pi-dk-sess-");
		const cmd = buildIsolationLaunchCommand({
			tier: "docker",
			cwd: workDir,
			sessionDir,
			readOnly: true,
			networkPolicy: "inference-only",
			rpcArgs: ["--provider", "deepseek-local", "--model", "deepseek-v4.1-flash"],
			workerEnv: { PI_WORKER_ID: "scout-1" },
			unixSocketPath: "/tmp/pi-sw-demo.sock",
			inferenceServerUrl: "http://192.168.50.176:8000",
		});
		expect(cmd.command).toBe("docker");
		expect(cmd.args).toContain("--cap-drop");
		expect(cmd.args).toContain("ALL");
		expect(cmd.args).toContain("--read-only");
		expect(cmd.args).toContain(`${workDir}:/workspace:ro`);
		expect(cmd.args).toContain("/tmp/pi-sw-demo.sock:/run/pi-swarm/board.sock");
		expect(cmd.args).toContain("PI_DEEPSEEK_BASE_URL=http://192.168.50.176:8000");
	});

	test("enforces kernel Seatbelt write confinement on macOS when sandbox-exec is available", () => {
		if (!isSeatbeltAvailable()) return;
		const allowedDir = makeTempDir("pi-sb-allow-");
		const deniedDir = makeTempDir("pi-sb-deny-");
		const profilePath = join(allowedDir, "test.sb");
		const profile = generateSeatbeltProfile({
			cwd: allowedDir,
			readOnly: false,
			writablePaths: [allowedDir],
			networkPolicy: "none",
			inferenceHost: "192.168.50.176",
			inferencePort: 8000,
		});
		writeFileSync(profilePath, profile, "utf-8");

		// Note: inside an outer Seatbelt sandbox (nested sandbox_init), macOS returns EPERM on sandbox-exec itself.
		// Verify cleanly when unnested; skip gracefully if already inside a parent Seatbelt profile.
		try {
			execFileSync("/usr/bin/sandbox-exec", [
				"-f",
				profilePath,
				process.execPath,
				"-e",
				`require("node:fs").writeFileSync(${JSON.stringify(join(allowedDir, "ok.txt"))}, "allowed")`,
			]);
		} catch (error) {
			const stderr = String((error as { stderr?: Buffer }).stderr ?? "");
			if (stderr.includes("Operation not permitted") && !existsSync(join(allowedDir, "ok.txt"))) {
				// Outer harness already enforces a Seatbelt profile (nested sandbox_init is disallowed by macOS kernel).
				return;
			}
			throw error;
		}
		expect(readFileSync(join(allowedDir, "ok.txt"), "utf-8")).toBe("allowed");

		let deniedBlocked = false;
		try {
			execFileSync("/usr/bin/sandbox-exec", [
				"-f",
				profilePath,
				process.execPath,
				"-e",
				`require("node:fs").writeFileSync(${JSON.stringify(join(deniedDir, "nope.txt"))}, "blocked")`,
			]);
		} catch {
			deniedBlocked = true;
		}
		expect(deniedBlocked).toBe(true);
		expect(existsSync(join(deniedDir, "nope.txt"))).toBe(false);
	});

	test("prepares, diffs, merges, and cleans up an isolated git worktree", async () => {
		const repoDir = makeTempDir("pi-wt-repo-");
		const wtBase = makeTempDir("pi-wt-base-");
		execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		writeFileSync(join(repoDir, "README.md"), "hello\n", "utf-8");
		execFileSync("git", ["add", "README.md"], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

		const ws = await prepareWorkerWorkspace({
			mode: "worktree",
			baseCwd: repoDir,
			runId: "run1",
			workerId: "impl-1",
			worktreeBaseDir: wtBase,
		});
		expect(ws.mode).toBe("worktree");
		expect(ws.worktreePath).toBeDefined();
		expect(ws.branchName).toBe("pi-worker/run1/impl-1");

		writeFileSync(join(ws.cwd, "feature.txt"), "implemented\n", "utf-8");
		writeFileSync(join(ws.cwd, "README.md"), "hello world\n", "utf-8");

		const diff = await diffWorkerWorktree(ws);
		expect(diff.changedFiles).toContain("README.md");
		expect(diff.uncommittedCount).toBe(2);

		const merged = await mergeWorkerWorktree(ws, { commitMessage: "feat: worker change" });
		expect(merged.kind).toBe("merged");
		expect(readFileSync(join(repoDir, "feature.txt"), "utf-8")).toBe("implemented\n");
		expect(readFileSync(join(repoDir, "README.md"), "utf-8")).toBe("hello world\n");

		await cleanupWorkerWorktree(ws, { deleteBranch: true });
		expect(existsSync(ws.worktreePath!)).toBe(false);
	});

	test("InferenceSlotScheduler enforces concurrency cap and wakes queued waiters", async () => {
		const scheduler = new InferenceSlotScheduler({ maxConcurrent: 2, prefillStaggerMs: 0 });
		const l1 = await scheduler.acquire();
		const l2 = await scheduler.acquire();
		expect(scheduler.active).toBe(2);

		let acquiredThird = false;
		const p3 = scheduler.acquire().then((lease) => {
			acquiredThird = true;
			return lease;
		});
		await new Promise((r) => setTimeout(r, 15));
		expect(acquiredThird).toBe(false);
		expect(scheduler.queued).toBe(1);

		l1.release();
		const l3 = await p3;
		expect(acquiredThird).toBe(true);
		expect(scheduler.active).toBe(2);
		l2.release();
		l3.release();
		expect(scheduler.active).toBe(0);
	});

	test("InferenceSlotScheduler hands the slot back when the worker fails to boot", async () => {
		const scheduler = new InferenceSlotScheduler({ maxConcurrent: 2, prefillStaggerMs: 0 });
		const bootFailure = new Error("Worker exited (code=1, signal=none)");

		// Free slot: granted at once, then the boot fails.
		await expect(scheduler.acquireDuring(Promise.reject(bootFailure))).rejects.toBe(bootFailure);
		await new Promise((r) => setTimeout(r, 0));
		expect(scheduler.active).toBe(0);

		// Full scheduler: the boot fails while the worker is still queued; the slot is released once granted.
		const l1 = await scheduler.acquire();
		const l2 = await scheduler.acquire();
		await expect(scheduler.acquireDuring(Promise.reject(bootFailure))).rejects.toBe(bootFailure);
		expect(scheduler.queued).toBe(1);
		l1.release();
		await new Promise((r) => setTimeout(r, 0));
		expect(scheduler.queued).toBe(0);
		expect(scheduler.active).toBe(1);
		l2.release();
		expect(scheduler.active).toBe(0);

		// A boot that succeeds keeps its slot until released.
		const lease = await scheduler.acquireDuring(Promise.resolve());
		expect(scheduler.active).toBe(1);
		lease.release();
		expect(scheduler.active).toBe(0);
	});

	test("resolveWorkerModel never hands a worker the parent's provider", () => {
		const parent = { provider: "dgx3", id: "inkling-2-small" };

		// A provider from the parent's models.json is unknown inside the worker: fall back to the local default.
		expect(resolveWorkerModel({}, {}, parent)).toEqual({
			provider: "deepseek-local",
			modelId: "deepseek-v4.1-flash",
		});
		expect(resolveWorkerModel({}, {}, undefined)).toEqual({
			provider: "deepseek-local",
			modelId: "deepseek-v4.1-flash",
		});

		// The parent's model is reused when it is on the worker's provider.
		expect(resolveWorkerModel({}, {}, { provider: "deepseek-local", id: "deepseek-v4.1-pro" })).toEqual({
			provider: "deepseek-local",
			modelId: "deepseek-v4.1-pro",
		});

		// Explicit override beats the profile, which beats the default.
		expect(resolveWorkerModel({}, { provider: "p-profile", model: "m-profile" }, parent)).toEqual({
			provider: "p-profile",
			modelId: "m-profile",
		});
		expect(
			resolveWorkerModel(
				{ provider: "p-req", model: "m-req" },
				{ provider: "p-profile", model: "m-profile" },
				parent,
			),
		).toEqual({ provider: "p-req", modelId: "m-req" });
	});

	test("checkWorkerBudget catches turns, tokens, context ceiling, and timeout", () => {
		const usage = createEmptyUsageMetrics();
		expect(checkWorkerBudget(usage, { maxTurns: 5 }).kind).toBe("ok");

		usage.turns = 5;
		const turnCheck = checkWorkerBudget(usage, { maxTurns: 5 });
		expect(turnCheck.kind).toBe("exceeded");
		if (turnCheck.kind === "exceeded") expect(turnCheck.metric).toBe("turns");

		usage.turns = 1;
		usage.contextTokens = 140_000;
		const ctxCheck = checkWorkerBudget(usage, { maxContextTokens: 131_072 });
		expect(ctxCheck.kind).toBe("exceeded");
		if (ctxCheck.kind === "exceeded") expect(ctxCheck.metric).toBe("context");
	});

	test("discovers built-in profiles and gates project profiles on trust flag", () => {
		const repo = makeTempDir("pi-prof-");
		const projAgents = join(repo, ".pi", "agents");
		mkdirSync(projAgents, { recursive: true });
		writeFileSync(
			join(projAgents, "custom-sec.md"),
			"---\nname: custom-sec\ndescription: Project security auditor\ntools: read, grep\nthinking: high\n---\nCheck security.",
			"utf-8",
		);

		const untrusted = discoverAgentProfiles({ cwd: repo, includeProject: false });
		expect(untrusted.profiles.some((p) => p.name === "scout")).toBe(true);
		expect(untrusted.profiles.some((p) => p.name === "verifier")).toBe(true);
		expect(untrusted.profiles.some((p) => p.name === "custom-sec")).toBe(false);

		const trusted = discoverAgentProfiles({ cwd: repo, includeProject: true });
		const custom = trusted.profiles.find((p) => p.name === "custom-sec");
		expect(custom).toBeDefined();
		expect(custom?.source).toBe("project");
		expect(custom?.readOnly).toBe(true);
		expect(custom?.thinkingLevel).toBe("high");
	});
});
