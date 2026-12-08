import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";
import { BackgroundTaskManager, type BackgroundTaskSnapshot } from "../src/extensions/bg-tasks/index.ts";

describe("bg-tasks and parallel batching rules", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runs a non-daemon background task, captures output, and fires completion callback", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
		tempDirs.push(logDir);
		const completed: BackgroundTaskSnapshot[] = [];
		const manager = new BackgroundTaskManager({
			logDir,
			onTaskComplete: (snap) => completed.push(snap),
		});

		const started = manager.start({
			command: "echo line-one && echo line-two",
			cwd: process.cwd(),
			label: "echo test",
		});
		expect(started.taskId).toBe("bg-1");
		expect(started.isDaemon).toBe(false);
		expect(started.notifyOnExit).toBe(true);

		const { timedOut, snapshot } = await manager.wait(started.taskId, { timeoutMs: 5_000 });
		expect(timedOut).toBe(false);
		expect(snapshot.status).toBe("exited");
		expect(snapshot.exitCode).toBe(0);
		expect(snapshot.tail).toContain("line-one");
		expect(snapshot.tail).toContain("line-two");
		expect(completed).toHaveLength(1);
		expect(completed[0]?.taskId).toBe(started.taskId);
	});

	test("starts, lists, and stops a daemon without firing completion notification", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "pi-bg-daemon-"));
		tempDirs.push(logDir);
		const completed: BackgroundTaskSnapshot[] = [];
		const manager = new BackgroundTaskManager({
			logDir,
			onTaskComplete: (snap) => completed.push(snap),
		});

		const started = manager.start({
			command: "sleep 30",
			cwd: process.cwd(),
			label: "dev server",
			isDaemon: true,
		});
		expect(started.isDaemon).toBe(true);
		expect(started.notifyOnExit).toBe(false);
		expect(manager.list()).toHaveLength(1);
		expect(manager.status(started.taskId).status).toBe("running");

		const stopped = manager.stop(started.taskId);
		expect(stopped.status).toBe("killed");
		expect(completed).toHaveLength(0);
	});

	test("includes parallel tool batching guidance in the default system prompt when tools are selected", () => {
		const withTools = buildSystemPrompt({
			selectedTools: ["read", "write", "edit", "bash"],
			contextFiles: [],
			skills: [],
			cwd: process.cwd(),
		});
		expect(withTools).toContain("Batch independent tool calls in a single turn");

		const emptyTools = buildSystemPrompt({
			selectedTools: [],
			contextFiles: [],
			skills: [],
			cwd: process.cwd(),
		});
		expect(emptyTools).not.toContain("Batch independent tool calls in a single turn");
	});
});
