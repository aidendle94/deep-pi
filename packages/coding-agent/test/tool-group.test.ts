import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test } from "vitest";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { ToolGroupComponent } from "../src/modes/interactive/components/tool-group.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

describe("ToolGroupComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("renders a single tool call directly without group chrome", () => {
		const tui = createFakeTui();
		const group = new ToolGroupComponent(tui, 1);
		const readTool = new ToolExecutionComponent(
			"read",
			"t1",
			{ path: "README.md" },
			{},
			createReadToolDefinition("/tmp"),
			tui,
			"/tmp",
		);
		readTool.updateResult({ content: [{ type: "text", text: "hello" }], isError: false });
		group.addTool(readTool);

		const rendered = stripAnsi(group.render(100).join("\n"));
		expect(rendered).toContain("read README.md");
		expect(rendered).not.toContain("Read 1 file");
		expect(rendered).not.toContain("Running");
	});

	test("shows live parallel tree while running and collapses homogeneous writes to one summary line", () => {
		const tui = createFakeTui();
		const writeDef = createWriteToolDefinition("/tmp");
		const group = new ToolGroupComponent(tui, 1);

		const files = [
			"studio-site/index.html",
			"studio-site/styles.css",
			"studio-site/app.js",
			"studio-site/verify.mjs",
		];
		const tools = files.map((file, idx) => {
			const t = new ToolExecutionComponent(
				"write",
				`w${idx}`,
				{ path: file, content: "line1\nline2\n" },
				{},
				writeDef,
				tui,
				"/tmp",
			);
			t.setArgsComplete();
			group.addTool(t);
			return t;
		});

		// While 2 of 4 are done, show live parallel tree.
		tools[0]!.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		tools[1]!.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

		const running = stripAnsi(group.render(100).join("\n"));
		expect(running).toContain("Running 4 tools (2/4 done)");
		expect(running).toContain("├ ✓ write studio-site/index.html");
		expect(running).toContain("└ … write studio-site/verify.mjs");

		// Once all 4 finish, collapse to one clean Claude Code-style line.
		tools[2]!.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		tools[3]!.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

		const collapsed = stripAnsi(group.render(100).join("\n"));
		expect(collapsed).toContain("▸ ✓ Wrote 4 files (index.html, styles.css, app.js, +1 more)");
		expect(collapsed).not.toContain("├");
		expect(collapsed).not.toContain("line1");

		// Clicking the header expands all 4 tools in place.
		const lines = group.render(100);
		const headerRow = lines.findIndex((line) => stripAnsi(line).includes("Wrote 4 files"));
		expect(headerRow).toBeGreaterThanOrEqual(0);
		const click: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 2,
			y: headerRow,
			screenX: 2,
			screenY: headerRow,
			width: 100,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(group.handleMouse(click)?.handled).toBe(true);
		const expanded = stripAnsi(group.render(100).join("\n"));
		expect(expanded).toContain("▾ ✓ Wrote 4 files");
		expect(expanded).toContain("line1");
	});

	test("summarizes mixed tool batches and surfaces failed tools immediately when collapsed", () => {
		const tui = createFakeTui();
		const group = new ToolGroupComponent(tui, 1);

		const r1 = new ToolExecutionComponent(
			"read",
			"r1",
			{ path: "a.ts" },
			{},
			createReadToolDefinition("/tmp"),
			tui,
			"/tmp",
		);
		const r2 = new ToolExecutionComponent(
			"read",
			"r2",
			{ path: "b.ts" },
			{},
			createReadToolDefinition("/tmp"),
			tui,
			"/tmp",
		);
		const b1 = new ToolExecutionComponent(
			"bash",
			"b1",
			{ command: "npm test" },
			{},
			createBashToolDefinition("/tmp", { exposeSessionEnvironment: false }),
			tui,
			"/tmp",
		);
		group.addTool(r1);
		group.addTool(r2);
		group.addTool(b1);

		r1.updateResult({ content: [{ type: "text", text: "a" }], isError: false, durationMs: 12 });
		r2.updateResult({ content: [{ type: "text", text: "b" }], isError: false, durationMs: 18 });
		b1.updateResult({ content: [{ type: "text", text: "FAIL: assertion error" }], isError: true, durationMs: 420 });

		const rendered = stripAnsi(group.render(100).join("\n"));
		expect(rendered).toContain("Read 2 files, ran 1 command");
		expect(rendered).toContain("1 failed");
		expect(rendered).toContain("FAIL: assertion error");
	});
});
