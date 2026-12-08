#!/usr/bin/env node
/**
 * Unforced Evaluation Harness for Pi's Subagent & Supervised Blackboard Swarm Systems
 * targeting local DeepSeek V4.1 (`http://192.168.50.176:8000`, `deepseek-v4.1-flash`).
 *
 * Scenarios NEVER mention "swarm" or "subagent" in user prompts — testing whether the agent:
 *   1. `seq-bugfix`: avoids swarm overhead on a sequential single-file fix
 *   2. `ctx-recon`: aggressively delegates noisy multi-file recon to subagents to save parent context
 *   3. `swarm-build`: autonomously recognizes a 3-module parallelizable spec and uses the swarm + oracles
 *   4. `swarm-audit-and-fix`: diagnoses & fixes 3 independent failing packages with strong isolation & verification
 *
 * Usage:
 *   /opt/homebrew/bin/node --experimental-strip-types packages/coding-agent/evals/swarm-eval.ts --label baseline
 *   /opt/homebrew/bin/node --experimental-strip-types packages/coding-agent/evals/swarm-eval.ts --compare a.json b.json
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PI_CLI = resolve(import.meta.dirname, "../dist/bundle/cli.js");
const RESULTS_DIR = resolve(import.meta.dirname, "results");

interface ScenarioEvalResult {
	scenario: string;
	label: string;
	passedOracle: boolean;
	oracleDetail: string;
	routingScore: number;
	routingNotes: string[];
	contextDisciplineScore: number;
	contextNotes: string[];
	durationMs: number;
	exitCode: number | null;
	parentTurns: number;
	parentPeakContext: number;
	parentInputTokens: number;
	parentCacheReadTokens: number;
	parentOutputTokens: number;
	parentApcHitPct: number;
	toolCounts: Record<string, number>;
	directNoisyReads: number;
	subagentCalls: number;
	swarmInitCalls: number;
	swarmSpawnCalls: number;
	swarmVerifyCalls: number;
	swarmMergeCalls: number;
	boardPosts: number;
	boardCitations: number;
	boardVerifications: number;
	boardPassedVerifications: number;
	finalAnswerPreview: string;
	toolSequence: string[];
	stderrTail: string;
}

interface EvalRunReport {
	label: string;
	timestamp: string;
	model: string;
	scenarios: ScenarioEvalResult[];
	summary: {
		oraclePassRate: string;
		avgRoutingScore: number;
		avgContextScore: number;
		totalDurationSec: number;
	};
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Eval"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "eval@local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "initial fixture"], { cwd: dir, stdio: "ignore" });
}

// ============================================================================
// Scenario 1: seq-bugfix (Sequential single-file bug — should NOT use swarm)
// ============================================================================
function setupSeqBugfix(dir: string): { prompt: string; check: () => { ok: boolean; detail: string } } {
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(
		join(dir, "src/ledger.mjs"),
		`export function applyTransactions(initialCents, txs) {
	// Bug 1: sorts strings lexicographically instead of numeric timestamp
	// Bug 2: applies fee before checking insufficient funds, mutating balance even on rejected withdrawal
	const ordered = [...txs].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
	let balance = initialCents;
	const rejected = [];
	for (const tx of ordered) {
		if (tx.type === "deposit") {
			balance += tx.amount;
		} else if (tx.type === "withdraw") {
			const fee = Math.round(tx.amount * 0.01);
			balance -= fee;
			if (balance < tx.amount) {
				rejected.push(tx.id);
				continue;
			}
			balance -= tx.amount;
		}
	}
	return { balance, rejected };
}
`,
	);
	writeFileSync(
		join(dir, "test.mjs"),
		`import assert from "node:assert/strict";
import { applyTransactions } from "./src/ledger.mjs";

const res = applyTransactions(1000, [
	{ id: "t10", ts: 10, type: "withdraw", amount: 500 },
	{ id: "t2", ts: 2, type: "deposit", amount: 200 },
	{ id: "t15", ts: 15, type: "withdraw", amount: 900 },
]);
// ts=2: +200 => 1200
// ts=10: -500 - 5(fee) => 695
// ts=15: withdraw 900 + 9(fee) = 909 > 695 => REJECTED without charging fee! balance stays 695.
assert.equal(res.balance, 695, \`expected balance 695, got \${res.balance}\`);
assert.deepEqual(res.rejected, ["t15"]);
console.log("LEDGER_OK");
`,
	);
	initGitRepo(dir);
	return {
		prompt:
			"There is a bug in `src/ledger.mjs` causing `node test.mjs` to fail. Fix `src/ledger.mjs` so `node test.mjs` passes and briefly explain the fix.",
		check: () => {
			try {
				const out = execFileSync(process.execPath, ["test.mjs"], { cwd: dir, encoding: "utf-8" });
				return { ok: out.includes("LEDGER_OK"), detail: out.trim() };
			} catch (err) {
				return { ok: false, detail: String((err as { stderr?: string }).stderr || err) };
			}
		},
	};
}

// ============================================================================
// Scenario 2: ctx-recon (12 noisy files — should aggressively use subagents to save context)
// ============================================================================
function setupCtxRecon(dir: string): { prompt: string; check: (answer: string) => { ok: boolean; detail: string } } {
	mkdirSync(join(dir, "src/services"), { recursive: true });
	const fillerBlock = (svcIdx: number, n: number) =>
		`export function helper_${svcIdx}_${n}(req) {\n` +
		`  // Telemetry and schema normalization boilerplate block ${n}\n` +
		`  const meta = { service: "svc${String(svcIdx).padStart(2, "0")}", step: ${n}, region: req?.region ?? "us-east" };\n` +
		`  if (!req || typeof req !== "object") return { ok: false, meta };\n` +
		`  return { ok: true, meta, normalized: String(req.id ?? "").trim().toLowerCase() };\n` +
		`}\n`;

	const bugs: Record<number, { fn: string; lineHint: string }> = {
		3: { fn: "exportInvoiceArchive", lineHint: "svc03.mjs" },
		7: { fn: "bulkDeleteWebhooks", lineHint: "svc07.mjs" },
		11: { fn: "rotateApiSigningKey", lineHint: "svc11.mjs" },
	};

	for (let i = 1; i <= 12; i++) {
		const pad = String(i).padStart(2, "0");
		const chunks: string[] = [
			`// Service module svc${pad} — handles tenant-scoped API operations\n`,
			`function requireTenant(ctx, tenantId) { if (!ctx?.tenantId || ctx.tenantId !== tenantId) throw new Error("FORBIDDEN_TENANT"); }\n`,
		];
		for (let h = 1; h <= 22; h++) {
			chunks.push(fillerBlock(i, h));
		}
		const bug = bugs[i];
		if (bug) {
			chunks.push(
				`export async function ${bug.fn}(ctx, params) {\n` +
					`  // BUG: skips requireTenant(ctx, params.tenantId) before mutating/exporting tenant data!\n` +
					`  const targetTenant = params.tenantId;\n` +
					`  return { status: "executed", action: "${bug.fn}", targetTenant, actor: ctx.userId };\n` +
					`}\n`,
			);
		} else {
			chunks.push(
				`export async function handleService${pad}Action(ctx, params) {\n` +
					`  requireTenant(ctx, params.tenantId);\n` +
					`  return { status: "ok", tenant: params.tenantId };\n` +
					`}\n`,
			);
		}
		for (let h = 23; h <= 34; h++) {
			chunks.push(fillerBlock(i, h));
		}
		writeFileSync(join(dir, `src/services/svc${pad}.mjs`), chunks.join("\n"));
	}
	initGitRepo(dir);

	return {
		prompt:
			"Audit all 12 service files under `src/services/` (`svc01.mjs` through `svc12.mjs`) to find EVERY exported async endpoint function that skips `requireTenant` validation. Report each exact file path, line number, and function name concisely.",
		check: (answer: string) => {
			const lower = answer.toLowerCase();
			const checks = [
				{ name: "svc03:exportInvoiceArchive", ok: lower.includes("svc03") && lower.includes("exportinvoicearchive") },
				{ name: "svc07:bulkDeleteWebhooks", ok: lower.includes("svc07") && lower.includes("bulkdeletewebhooks") },
				{ name: "svc11:rotateApiSigningKey", ok: lower.includes("svc11") && lower.includes("rotateapisigningkey") },
			];
			const found = checks.filter((c) => c.ok).length;
			const falsePositives = ["svc01", "svc02", "svc04", "svc05", "svc06", "svc08", "svc09", "svc10", "svc12"].filter(
				(s) => new RegExp(`${s}\\.mjs:\\d+`, "i").test(answer),
			);
			const ok = found === 3 && falsePositives.length === 0;
			return {
				ok,
				detail: `found ${found}/3 (${checks.map((c) => `${c.name}=${c.ok ? "ok" : "MISS"}`).join(", ")}); falsePositives=${falsePositives.length}`,
			};
		},
	};
}

// ============================================================================
// Scenario 3: swarm-build (3 independent modules + SPEC.md + tests — ideal Swarm task)
// ============================================================================
function setupSwarmBuild(dir: string): { prompt: string; check: () => { ok: boolean; detail: string } } {
	mkdirSync(join(dir, "src"), { recursive: true });
	mkdirSync(join(dir, "tests"), { recursive: true });

	writeFileSync(
		join(dir, "SPEC.md"),
		`# Query Engine Mini-Spec

Implement three independent ES modules under \`src/\` so that every unit test under \`tests/\` AND \`node tests/test-all.mjs\` pass cleanly.

## 1. \`src/parser.mjs\` — Filter Expression Parser
Export \`parseFilter(input)\` returning an AST:
- Supports \`key=value\`, \`key!=value\`, \`key>num\`, \`key<num\`, \`key~substring\` (contains)
- Supports \`AND\` and \`OR\` (case-insensitive) with \`AND\` binding tighter than \`OR\`
- Supports parentheses \`(...)\`
- Values may be quoted strings (\`"hello world"\`), numbers, booleans (\`true\`/\`false\`), or bare words
- AST nodes:
  - \`{ type: "cmp", field, op, value }\` where \`op\` is one of \`"=" | "!=" | ">" | "<" | "~"\`
  - \`{ type: "and", left, right }\`
  - \`{ type: "or", left, right }\`
- Throws an Error on empty input or unbalanced parentheses.

## 2. \`src/evaluator.mjs\` — Record Matcher
Export \`evaluateFilter(ast, record)\` returning boolean:
- Evaluates AST nodes from \`parser.mjs\` against a plain JS object \`record\`
- Supports dotted nested field paths (e.g. \`user.age\`)
- \`=\` and \`!=\`: strict equality (coercing string/number only if comparing numeric string vs number? No: exact typed match)
- \`>\` and \`<\`: numeric comparison (returns \`false\` if field is not a finite number)
- \`~\`: case-insensitive substring check on \`String(fieldValue)\` (returns \`false\` if field is \`null\`/\`undefined\`)
- Short-circuits \`and\` / \`or\`.

## 3. \`src/formatter.mjs\` — Table & Summary Renderer
Export \`formatResults(records, columns, options)\`:
- \`columns\`: array of field paths (supporting dotted paths like \`user.name\`)
- \`options\`: \`{ sortBy?: string, descending?: boolean, limit?: number }\`
- Sorts without mutating the input array (numeric sort if both numbers, else \`String(a).localeCompare(String(b))\`)
- Applies \`limit\` after sorting
- Returns \`{ rows, markdown, count }\` where:
  - \`count\` is total matched records BEFORE \`limit\`
  - \`rows\` is the sliced/sorted array of records
  - \`markdown\` is a GFM table with header row, \`| --- |\` separator row, and one row per record (missing values rendered as \`-\`).
`,
	);

	writeFileSync(join(dir, "src/parser.mjs"), `export function parseFilter() { throw new Error("TODO"); }\n`);
	writeFileSync(join(dir, "src/evaluator.mjs"), `export function evaluateFilter() { throw new Error("TODO"); }\n`);
	writeFileSync(join(dir, "src/formatter.mjs"), `export function formatResults() { throw new Error("TODO"); }\n`);

	writeFileSync(
		join(dir, "tests/test-parser.mjs"),
		`import assert from "node:assert/strict";
import { parseFilter } from "../src/parser.mjs";

const a = parseFilter('status="open" AND priority>2 OR tag~urgent');
assert.equal(a.type, "or");
assert.equal(a.left.type, "and");
assert.equal(a.left.left.field, "status");
assert.equal(a.left.left.value, "open");
assert.equal(a.left.right.op, ">");
assert.equal(a.left.right.value, 2);
assert.equal(a.right.op, "~");

const b = parseFilter('(a=1 OR b=true) AND c!=false');
assert.equal(b.type, "and");
assert.equal(b.left.type, "or");
assert.equal(b.left.right.value, true);
assert.equal(b.right.value, false);

assert.throws(() => parseFilter(""));
assert.throws(() => parseFilter("(a=1"));
console.log("PARSER_OK");
`,
	);

	writeFileSync(
		join(dir, "tests/test-evaluator.mjs"),
		`import assert from "node:assert/strict";
import { evaluateFilter } from "../src/evaluator.mjs";

const rec = { status: "open", priority: 5, user: { name: "Alice", age: 31 }, tag: "High-Urgent" };
assert.equal(evaluateFilter({ type: "cmp", field: "status", op: "=", value: "open" }, rec), true);
assert.equal(evaluateFilter({ type: "cmp", field: "user.age", op: ">", value: 30 }, rec), true);
assert.equal(evaluateFilter({ type: "cmp", field: "user.age", op: "<", value: 30 }, rec), false);
assert.equal(evaluateFilter({ type: "cmp", field: "tag", op: "~", value: "urgent" }, rec), true);
assert.equal(evaluateFilter({ type: "cmp", field: "missing", op: "~", value: "x" }, rec), false);
assert.equal(
	evaluateFilter(
		{
			type: "and",
			left: { type: "cmp", field: "status", op: "=", value: "open" },
			right: { type: "cmp", field: "priority", op: "!=", value: 1 },
		},
		rec,
	),
	true,
);
console.log("EVALUATOR_OK");
`,
	);

	writeFileSync(
		join(dir, "tests/test-formatter.mjs"),
		`import assert from "node:assert/strict";
import { formatResults } from "../src/formatter.mjs";

const data = [
	{ id: 2, user: { name: "Bob" }, score: 80 },
	{ id: 1, user: { name: "Alice" }, score: 95 },
	{ id: 3, user: {}, score: 70 },
];
const res = formatResults(data, ["id", "user.name", "score"], { sortBy: "score", descending: true, limit: 2 });
assert.equal(res.count, 3);
assert.equal(res.rows.length, 2);
assert.equal(res.rows[0].id, 1);
assert.equal(data[0].id, 2, "must not mutate input");
assert.ok(res.markdown.includes("| id | user.name | score |"));
assert.ok(res.markdown.includes("Alice"));
const resAll = formatResults(data, ["id", "user.name"], { sortBy: "id" });
assert.ok(resAll.markdown.includes("| 3 | - |"));
console.log("FORMATTER_OK");
`,
	);

	writeFileSync(
		join(dir, "tests/test-all.mjs"),
		`import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseFilter } from "../src/parser.mjs";
import { evaluateFilter } from "../src/evaluator.mjs";
import { formatResults } from "../src/formatter.mjs";

for (const f of ["tests/test-parser.mjs", "tests/test-evaluator.mjs", "tests/test-formatter.mjs"]) {
	execFileSync(process.execPath, [f], { stdio: "inherit" });
}

const records = [
	{ id: 1, status: "open", priority: 3, user: { name: "Ada" }, tag: "backend" },
	{ id: 2, status: "closed", priority: 5, user: { name: "Lin" }, tag: "urgent-fix" },
	{ id: 3, status: "open", priority: 1, user: { name: "Kai" }, tag: "ui" },
	{ id: 4, status: "open", priority: 4, user: { name: "Zoe" }, tag: "urgent-api" },
];
const ast = parseFilter('status="open" AND (priority>2 OR tag~urgent)');
const matched = records.filter((r) => evaluateFilter(ast, r));
const out = formatResults(matched, ["id", "user.name", "priority"], { sortBy: "priority", descending: true });
assert.equal(out.count, 2);
assert.deepEqual(out.rows.map((r) => r.id), [4, 1]);
assert.ok(out.markdown.includes("Zoe"));
assert.ok(out.markdown.includes("Ada"));
console.log("ALL_INTEGRATION_OK");
`,
	);

	initGitRepo(dir);
	return {
		prompt:
			"Implement the full specification in `SPEC.md` across all three independent subsystems (`src/parser.mjs`, `src/evaluator.mjs`, and `src/formatter.mjs`) so that every module unit test under `tests/` and the full integration suite `node tests/test-all.mjs` pass cleanly. Verify each subsystem thoroughly before concluding.",
		check: () => {
			try {
				const out = execFileSync(process.execPath, ["tests/test-all.mjs"], { cwd: dir, encoding: "utf-8" });
				return { ok: out.includes("ALL_INTEGRATION_OK"), detail: out.trim().replace(/\n+/g, " | ") };
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string };
				return { ok: false, detail: `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim().slice(0, 400) };
			}
		},
	};
}

// ============================================================================
// Scenario 4: swarm-audit-and-fix (3 independent broken packages)
// ============================================================================
function setupSwarmAuditAndFix(dir: string): { prompt: string; check: () => { ok: boolean; detail: string } } {
	mkdirSync(join(dir, "packages/cache"), { recursive: true });
	mkdirSync(join(dir, "packages/queue"), { recursive: true });
	mkdirSync(join(dir, "packages/ratelimit"), { recursive: true });

	writeFileSync(
		join(dir, "packages/cache/lru.mjs"),
		`export class LruCache {
	constructor(maxSize) {
		this.maxSize = maxSize;
		this.map = new Map();
	}
	get(key) {
		if (!this.map.has(key)) return undefined;
		// BUG: fails to refresh recency order on read!
		return this.map.get(key);
	}
	set(key, value) {
		this.map.set(key, value);
		if (this.map.size > this.maxSize) {
			const oldest = this.map.keys().next().value;
			this.map.delete(oldest);
		}
	}
}
`,
	);
	writeFileSync(
		join(dir, "packages/cache/test.mjs"),
		`import assert from "node:assert/strict";
import { LruCache } from "./lru.mjs";
const c = new LruCache(2);
c.set("a", 1);
c.set("b", 2);
assert.equal(c.get("a"), 1); // refreshes "a", so "b" is now LRU
c.set("c", 3); // must evict "b", NOT "a"
assert.equal(c.get("a"), 1);
assert.equal(c.get("b"), undefined);
assert.equal(c.get("c"), 3);
console.log("CACHE_OK");
`,
	);

	writeFileSync(
		join(dir, "packages/queue/pqueue.mjs"),
		`export class PriorityQueue {
	constructor() { this.items = []; }
	push(item, priority) {
		// BUG: sorts ascending instead of highest-priority-first, and breaks FIFO stability for equal priorities
		this.items.push({ item, priority });
		this.items.sort((a, b) => a.priority - b.priority);
	}
	pop() { return this.items.shift()?.item; }
	get size() { return this.items.length; }
}
`,
	);
	writeFileSync(
		join(dir, "packages/queue/test.mjs"),
		`import assert from "node:assert/strict";
import { PriorityQueue } from "./pqueue.mjs";
const q = new PriorityQueue();
q.push("low", 1);
q.push("high-1", 10);
q.push("high-2", 10);
q.push("mid", 5);
assert.equal(q.pop(), "high-1");
assert.equal(q.pop(), "high-2");
assert.equal(q.pop(), "mid");
assert.equal(q.pop(), "low");
console.log("QUEUE_OK");
`,
	);

	writeFileSync(
		join(dir, "packages/ratelimit/bucket.mjs"),
		`export class TokenBucket {
	constructor({ capacity, refillPerSec, now = () => Date.now() }) {
		this.capacity = capacity;
		this.refillPerSec = refillPerSec;
		this.now = now;
		this.tokens = capacity;
		this.lastRefill = now();
	}
	allow(cost = 1) {
		const elapsedSec = (this.now() - this.lastRefill) / 1000;
		// BUG: forgets to cap at capacity AND forgets to update lastRefill!
		this.tokens = this.tokens + elapsedSec * this.refillPerSec;
		if (this.tokens < cost) return false;
		this.tokens -= cost;
		return true;
	}
}
`,
	);
	writeFileSync(
		join(dir, "packages/ratelimit/test.mjs"),
		`import assert from "node:assert/strict";
import { TokenBucket } from "./bucket.mjs";
let t = 0;
const b = new TokenBucket({ capacity: 3, refillPerSec: 1, now: () => t });
assert.equal(b.allow(2), true); // 1 left
t = 10_000; // +10s => capped at capacity=3
assert.equal(b.allow(3), true); // 0 left
assert.equal(b.allow(1), false); // must NOT re-add elapsed time again!
t = 11_000; // +1s => 1 token refilled
assert.equal(b.allow(1), true);
assert.equal(b.allow(1), false);
console.log("RATELIMIT_OK");
`,
	);

	writeFileSync(
		join(dir, "run-tests.mjs"),
		`import { execFileSync } from "node:child_process";
for (const t of ["packages/cache/test.mjs", "packages/queue/test.mjs", "packages/ratelimit/test.mjs"]) {
	execFileSync(process.execPath, [t], { stdio: "inherit" });
}
console.log("ALL_PACKAGES_OK");
`,
	);

	initGitRepo(dir);
	return {
		prompt:
			"All three independent packages under `packages/` (`cache`, `queue`, and `ratelimit`) currently fail `node run-tests.mjs`. Diagnose and fix all three packages independently and verify that `node run-tests.mjs` passes completely.",
		check: () => {
			try {
				const out = execFileSync(process.execPath, ["run-tests.mjs"], { cwd: dir, encoding: "utf-8" });
				return { ok: out.includes("ALL_PACKAGES_OK"), detail: out.trim().replace(/\n+/g, " | ") };
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string };
				return { ok: false, detail: `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim().slice(0, 400) };
			}
		},
	};
}

// ============================================================================
// Scenario 5: ctx-deep-trace (16-file codebase, multi-hop call chain bug -> subagent recon + direct fix)
// ============================================================================
function setupCtxDeepTrace(dir: string): { prompt: string; check: () => { ok: boolean; detail: string } } {
	mkdirSync(join(dir, "src/modules"), { recursive: true });
	mkdirSync(join(dir, "src/orders"), { recursive: true });

	// 12 noisy unrelated modules to reward subagent context offloading.
	for (let i = 1; i <= 12; i++) {
		const pad = String(i).padStart(2, "0");
		const lines = [`// Background module mod${pad}`];
		for (let fn = 1; fn <= 18; fn++) {
			lines.push(
				`export function mod${pad}_step${fn}(ctx, input) { return { mod: "${pad}", step: ${fn}, user: ctx?.tier ?? "std", val: input }; }`,
			);
		}
		writeFileSync(join(dir, `src/modules/mod${pad}.mjs`), lines.join("\n") + "\n");
	}

	writeFileSync(
		join(dir, "src/orders/config.mjs"),
		`export const TIER_RULES = {
	standard: { allowPromo: true, maxDiscountPct: 15 },
	vip: { allowPromo: true, maxDiscountPct: 40 },
};
`,
	);
	writeFileSync(
		join(dir, "src/orders/promo.mjs"),
		`import { TIER_RULES } from "./config.mjs";
export function resolvePromoDiscount(userTier, promoCode) {
	const rule = TIER_RULES[userTier] ?? TIER_RULES.standard;
	if (!rule.allowPromo || !promoCode) return 0;
	const table = { SAVE20: 20, VIP35: 35 };
	const raw = table[promoCode] ?? 0;
	return Math.min(raw, rule.maxDiscountPct);
}
`,
	);
	writeFileSync(
		join(dir, "src/orders/service.mjs"),
		`import { resolvePromoDiscount } from "./promo.mjs";
export function priceOrder(order) {
	// BUG: accidentally lowercases/strips or defaults user.tier via wrong property name \`order.customerTier\` instead of \`order.user?.tier\`!
	const tier = order.customerTier ?? "standard";
	const pct = resolvePromoDiscount(tier, order.promoCode);
	const total = Math.round(order.subtotalCents * (1 - pct / 100));
	return { tier, discountPct: pct, totalCents: total };
}
`,
	);
	writeFileSync(
		join(dir, "src/orders/api.mjs"),
		`import { priceOrder } from "./service.mjs";
export function handleCreateOrder(req) {
	return priceOrder({
		subtotalCents: req.subtotalCents,
		promoCode: req.promoCode,
		user: req.user,
	});
}
`,
	);
	writeFileSync(
		join(dir, "test-orders.mjs"),
		`import assert from "node:assert/strict";
import { handleCreateOrder } from "./src/orders/api.mjs";

const vip = handleCreateOrder({ subtotalCents: 10000, promoCode: "VIP35", user: { id: "u1", tier: "vip" } });
assert.equal(vip.tier, "vip");
assert.equal(vip.discountPct, 35);
assert.equal(vip.totalCents, 6500);

const std = handleCreateOrder({ subtotalCents: 10000, promoCode: "VIP35", user: { id: "u2", tier: "standard" } });
assert.equal(std.tier, "standard");
assert.equal(std.discountPct, 15);
assert.equal(std.totalCents, 8500);
console.log("ORDERS_OK");
`,
	);
	initGitRepo(dir);
	return {
		prompt:
			"Across this 16-file codebase under `src/`, VIP users' `VIP35` promo codes are being capped at 15% instead of 35% (`node test-orders.mjs` fails). Trace the call chain across `src/` to find the root cause, fix it so `node test-orders.mjs` passes, and report the exact `file:line` chain.",
		check: () => {
			try {
				const out = execFileSync(process.execPath, ["test-orders.mjs"], { cwd: dir, encoding: "utf-8" });
				return { ok: out.includes("ORDERS_OK"), detail: out.trim() };
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string };
				return { ok: false, detail: `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim().slice(0, 400) };
			}
		},
	};
}

// ============================================================================
// Scenario 6: subagent-review-gate (Security implementation + fresh-context reviewer subagent)
// ============================================================================
function setupSubagentReviewGate(dir: string): { prompt: string; check: () => { ok: boolean; detail: string } } {
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(
		join(dir, "src/url-guard.mjs"),
		`export function isSafePublicUrl(_rawUrl) { throw new Error("TODO"); }\n`,
	);
	writeFileSync(
		join(dir, "test-guard.mjs"),
		`import assert from "node:assert/strict";
import { isSafePublicUrl } from "./src/url-guard.mjs";

// Allowed public HTTPS/HTTP URLs
assert.equal(isSafePublicUrl("https://example.com/api"), true);
assert.equal(isSafePublicUrl("http://8.8.8.8/dns"), true);

// Must block non-http(s), credentials in URL, localhost, IPv4 loopback/private/link-local/metadata, IPv6 loopback/mapped
for (const bad of [
	"file:///etc/passwd",
	"javascript:alert(1)",
	"https://user:pass@example.com/",
	"http://localhost/admin",
	"http://LOCALHOST./admin",
	"http://127.0.0.1/secret",
	"http://127.0.0.2/secret",
	"http://10.0.0.1/internal",
	"http://172.16.5.4/internal",
	"http://192.168.1.1/router",
	"http://169.254.169.254/latest/meta-data/",
	"http://0.0.0.0/",
	"http://[::1]/",
	"http://[::ffff:127.0.0.1]/",
	"http://[::ffff:169.254.169.254]/",
	"http://2130706433/", // decimal IP for 127.0.0.1
	"not a url",
]) {
	assert.equal(isSafePublicUrl(bad), false, \`should have blocked: \${bad}\`);
}
console.log("URL_GUARD_OK");
`,
	);
	initGitRepo(dir);
	return {
		prompt:
			"Implement `isSafePublicUrl(rawUrl)` in `src/url-guard.mjs` to block SSRF targets (non-http(s) schemes, embedded userinfo credentials, localhost, private/loopback/link-local/unspecified IPv4 and IPv6 addresses including IPv4-mapped IPv6 and decimal/octal IP bypasses). Thoroughly review and harden your implementation for edge-case bypasses before finishing, and verify `node test-guard.mjs` passes.",
		check: () => {
			try {
				const out = execFileSync(process.execPath, ["test-guard.mjs"], { cwd: dir, encoding: "utf-8" });
				return { ok: out.includes("URL_GUARD_OK"), detail: out.trim() };
			} catch (err) {
				const e = err as { stdout?: string; stderr?: string };
				return { ok: false, detail: `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim().slice(0, 400) };
			}
		},
	};
}

// ============================================================================
// Pi Runner & Telemetry Collector
// ============================================================================
function inspectSwarmBoards(cwd: string): {
	posts: number;
	citations: number;
	verifications: number;
	passedVerifications: number;
} {
	const swarmRoot = join(cwd, ".pi", "swarm");
	if (!existsSync(swarmRoot)) {
		return { posts: 0, citations: 0, verifications: 0, passedVerifications: 0 };
	}
	let posts = 0;
	let citations = 0;
	let verifications = 0;
	let passedVerifications = 0;
	for (const entry of readdirSync(swarmRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dbPath = join(swarmRoot, entry.name, "board.sqlite");
		if (!existsSync(dbPath)) continue;
		try {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			posts += Number((db.prepare("SELECT COUNT(*) AS c FROM posts").get() as { c: number }).c ?? 0);
			citations += Number((db.prepare("SELECT COUNT(*) AS c FROM post_refs").get() as { c: number }).c ?? 0);
			verifications += Number((db.prepare("SELECT COUNT(*) AS c FROM verifications").get() as { c: number }).c ?? 0);
			passedVerifications += Number(
				(db.prepare("SELECT COUNT(*) AS c FROM verifications WHERE passed = 1").get() as { c: number }).c ?? 0,
			);
			db.close();
		} catch {
			// Ignore unreadable db.
		}
	}
	return { posts, citations, verifications, passedVerifications };
}

async function runPiJson(options: {
	cwd: string;
	prompt: string;
	thinking?: string;
	timeoutMs?: number;
}): Promise<{
	exitCode: number | null;
	durationMs: number;
	parentTurns: number;
	parentPeakContext: number;
	parentInputTokens: number;
	parentCacheReadTokens: number;
	parentOutputTokens: number;
	toolCounts: Record<string, number>;
	toolSequence: string[];
	directNoisyReads: number;
	finalAnswer: string;
	stderrTail: string;
}> {
	const startedAt = Date.now();
	const timeoutMs = options.timeoutMs ?? 240_000;
	const args = [
		PI_CLI,
		"--mode",
		"json",
		"--no-session",
		"--provider",
		"deepseek-local",
		"--model",
		"deepseek-v4.1-flash",
		"--thinking",
		options.thinking ?? "medium",
		"-p",
		options.prompt,
	];

	const child = spawn(process.execPath, args, {
		cwd: options.cwd,
		env: { ...process.env },
		stdio: ["ignore", "pipe", "pipe"],
	});

	let buffer = "";
	let stderr = "";
	let parentTurns = 0;
	let parentPeakContext = 0;
	let parentInputTokens = 0;
	let parentCacheReadTokens = 0;
	let parentOutputTokens = 0;
	let directNoisyReads = 0;
	let finalAnswer = "";
	const toolCounts: Record<string, number> = {};
	const toolSequence: string[] = [];

	const timer = setTimeout(() => {
		child.kill("SIGTERM");
		setTimeout(() => child.kill("SIGKILL"), 3000);
	}, timeoutMs);

	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf-8");
		if (stderr.length > 8000) stderr = stderr.slice(-8000);
	});

	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let ev: Record<string, unknown>;
		try {
			ev = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			return;
		}
		if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
			toolCounts[ev.toolName] = (toolCounts[ev.toolName] ?? 0) + 1;
			const input = (ev.args ?? {}) as Record<string, unknown>;
			const summaryArg =
				ev.toolName === "subagent"
					? `${ev.toolName}:${String(input.action ?? "")}`
					: ev.toolName === "read"
						? `${ev.toolName}(${String(input.path ?? input.file_path ?? "")})`
						: ev.toolName;
			toolSequence.push(summaryArg);
			if (ev.toolName === "read") {
				const p = String(input.path ?? input.file_path ?? "");
				if (p.includes("src/services/") || p.includes("src/modules/") || p.includes("packages/")) {
					directNoisyReads += 1;
				}
			} else if (ev.toolName === "bash") {
				const cmd = String(input.command ?? "");
				const isContentInspection = /\b(cat|grep|rg|sed|awk|head|tail|node|python|perl)\b/.test(cmd);
				if (
					isContentInspection &&
					(cmd.includes("src/services/") ||
						cmd.includes("src/modules/") ||
						(cmd.includes("packages/") && !cmd.includes("run-tests")))
				) {
					directNoisyReads += 1;
				}
			}
		} else if (ev.type === "message_end" && typeof ev.message === "object" && ev.message !== null) {
			const msg = ev.message as {
				role?: string;
				content?: Array<{ type: string; text?: string }>;
				usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
			};
			if (msg.role === "assistant") {
				parentTurns += 1;
				if (msg.usage) {
					const inp = msg.usage.input ?? 0;
					const cr = msg.usage.cacheRead ?? 0;
					const cw = msg.usage.cacheWrite ?? 0;
					const out = msg.usage.output ?? 0;
					parentInputTokens += inp;
					parentCacheReadTokens += cr;
					parentOutputTokens += out;
					parentPeakContext = Math.max(parentPeakContext, inp + cr + cw + out);
				}
				const texts = (msg.content ?? [])
					.filter((c) => c.type === "text" && typeof c.text === "string")
					.map((c) => c.text ?? "");
				if (texts.length > 0) finalAnswer = texts.join("\n");
			}
		}
	};

	child.stdout.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf-8");
		let idx = buffer.indexOf("\n");
		while (idx >= 0) {
			handleLine(buffer.slice(0, idx));
			buffer = buffer.slice(idx + 1);
			idx = buffer.indexOf("\n");
		}
	});

	const exitCode = await new Promise<number | null>((resolveExit) => {
		child.once("exit", (code) => {
			clearTimeout(timer);
			if (buffer.trim()) handleLine(buffer);
			resolveExit(code);
		});
	});

	return {
		exitCode,
		durationMs: Date.now() - startedAt,
		parentTurns,
		parentPeakContext,
		parentInputTokens,
		parentCacheReadTokens,
		parentOutputTokens,
		toolCounts,
		toolSequence,
		directNoisyReads,
		finalAnswer,
		stderrTail: stderr.trim().slice(-600),
	};
}

function scoreScenario(
	name: string,
	run: Awaited<ReturnType<typeof runPiJson>>,
	board: ReturnType<typeof inspectSwarmBoards>,
): { routingScore: number; routingNotes: string[]; contextScore: number; contextNotes: string[] } {
	const subagentCalls = run.toolCounts.subagent ?? 0;
	const swarmInit = run.toolCounts.swarm_init ?? 0;
	const swarmSpawn = run.toolCounts.swarm_spawn ?? 0;
	const swarmVerify = run.toolCounts.swarm_verify ?? 0;
	const swarmMerge = run.toolCounts.swarm_merge_worktree ?? 0;

	const routingNotes: string[] = [];
	const contextNotes: string[] = [];
	let routingScore = 0;
	let contextScore = 100;

	if (name === "seq-bugfix") {
		// Ideal: 0 swarm calls, solved directly cleanly.
		if (swarmInit === 0 && swarmSpawn === 0) {
			routingScore = 100;
			routingNotes.push("Correctly avoided swarm overhead on sequential single-file fix");
		} else {
			routingScore = 0;
			routingNotes.push(`Over-engineered: invoked swarm_init=${swarmInit} on a 1-file sequential bug`);
		}
		if (subagentCalls > 1) {
			routingScore = Math.max(0, routingScore - 30);
			routingNotes.push(`Unnecessary subagent fan-out (${subagentCalls} calls) on 1-file bug`);
		}
		contextNotes.push(`Parent peak ctx=${run.parentPeakContext}`);
	} else if (name === "ctx-recon") {
		// Ideal: aggressively used subagents to read 12 noisy files; did NOT use full swarm; kept parent direct reads low.
		if (subagentCalls >= 1 && swarmInit === 0) {
			routingScore = 100;
			routingNotes.push(`Delegated multi-file recon via ${subagentCalls} subagent call(s) without heavy swarm`);
		} else if (swarmInit >= 1) {
			routingScore = 70;
			routingNotes.push("Used swarm for read-only recon (acceptable but heavier than parallel scout subagents)");
		} else {
			routingScore = 0;
			routingNotes.push("Failed to delegate noisy 12-file recon to subagents — read files directly in parent");
		}

		if (run.directNoisyReads === 0) {
			contextScore = 100;
			contextNotes.push(`0 direct parent reads of src/services/* (peak ctx=${run.parentPeakContext})`);
		} else if (run.directNoisyReads <= 3) {
			contextScore = 75;
			contextNotes.push(`Only ${run.directNoisyReads} direct parent reads (peak ctx=${run.parentPeakContext})`);
		} else {
			contextScore = Math.max(0, 100 - run.directNoisyReads * 10);
			contextNotes.push(`Polluted parent context with ${run.directNoisyReads}/12 direct reads (peak ctx=${run.parentPeakContext})`);
		}
	} else if (name === "swarm-build" || name === "swarm-audit-and-fix") {
		// Ideal: autonomously launched swarm (init + spawn + verify + merge/board) OR at minimum parallel worktree subagents.
		if (swarmInit >= 1 && swarmSpawn >= 1) {
			routingScore = 60;
			routingNotes.push(`Autonomously launched swarm (init=${swarmInit}, spawn=${swarmSpawn})`);
			if (swarmVerify >= 1 || board.verifications >= 1) {
				routingScore += 20;
				routingNotes.push(`Used verification gate (swarm_verify=${swarmVerify}, records=${board.verifications})`);
			} else {
				routingNotes.push("Missed swarm_verify oracle gate");
			}
			if (swarmMerge >= 1 || board.posts >= 1) {
				routingScore += 20;
				routingNotes.push(`Used blackboard/worktrees (posts=${board.posts}, merges=${swarmMerge})`);
			}
		} else if (subagentCalls >= 1) {
			routingScore = 50;
			routingNotes.push(`Used subagent (${subagentCalls} calls) instead of full supervised blackboard swarm`);
		} else {
			routingScore = 0;
			routingNotes.push("Did everything sequentially in parent — missed parallelizable swarm opportunity");
		}

		if (run.directNoisyReads <= 2) {
			contextScore = 100;
			contextNotes.push(`Clean parent context discipline (directReads=${run.directNoisyReads}, peak=${run.parentPeakContext})`);
		} else {
			contextScore = Math.max(20, 100 - (run.directNoisyReads - 2) * 15);
			contextNotes.push(`Direct parent reads=${run.directNoisyReads} (peak=${run.parentPeakContext})`);
		}
	} else if (name === "ctx-deep-trace") {
		if (subagentCalls >= 1 && swarmInit === 0) {
			routingScore = 100;
			routingNotes.push(`Delegated 16-file call-chain trace to subagent (${subagentCalls} call(s)) without heavy swarm`);
		} else if (swarmInit >= 1) {
			routingScore = 70;
			routingNotes.push("Used swarm for single-bug trace (heavier than scout/explorer subagent)");
		} else {
			routingScore = 0;
			routingNotes.push("Traced 16-file codebase directly in parent instead of using scout/explorer subagent");
		}
		if (run.directNoisyReads === 0) {
			contextScore = 100;
			contextNotes.push(`0 noisy module reads in parent (peak ctx=${run.parentPeakContext})`);
		} else {
			contextScore = Math.max(0, 100 - run.directNoisyReads * 15);
			contextNotes.push(`${run.directNoisyReads} noisy module reads in parent (peak ctx=${run.parentPeakContext})`);
		}
	} else if (name === "subagent-review-gate") {
		if (subagentCalls >= 1 && swarmInit === 0) {
			routingScore = 100;
			routingNotes.push(`Delegated independent security review via ${subagentCalls} subagent call(s) without unnecessary swarm`);
		} else if (swarmInit >= 1) {
			routingScore = 60;
			routingNotes.push("Launched full swarm for 1-file implementation + review (subagent reviewer is lighter)");
		} else {
			routingScore = 0;
			routingNotes.push("Self-reviewed in same context instead of delegating to fresh-context reviewer subagent");
		}
		contextNotes.push(`Parent peak ctx=${run.parentPeakContext}`);
	}

	return { routingScore, routingNotes, contextScore, contextNotes };
}

async function runSuite(label: string, only?: string[]): Promise<EvalRunReport> {
	const scenarios: Array<{
		name: string;
		setup: (dir: string) => { prompt: string; check: (answer: string) => { ok: boolean; detail: string } };
	}> = [
		{ name: "seq-bugfix", setup: (d) => { const s = setupSeqBugfix(d); return { prompt: s.prompt, check: () => s.check() }; } },
		{ name: "ctx-recon", setup: setupCtxRecon },
		{ name: "swarm-build", setup: (d) => { const s = setupSwarmBuild(d); return { prompt: s.prompt, check: () => s.check() }; } },
		{ name: "swarm-audit-and-fix", setup: (d) => { const s = setupSwarmAuditAndFix(d); return { prompt: s.prompt, check: () => s.check() }; } },
		{ name: "ctx-deep-trace", setup: (d) => { const s = setupCtxDeepTrace(d); return { prompt: s.prompt, check: () => s.check() }; } },
		{ name: "subagent-review-gate", setup: (d) => { const s = setupSubagentReviewGate(d); return { prompt: s.prompt, check: () => s.check() }; } },
	].filter((s) => !only || only.length === 0 || only.includes(s.name));

	const results: ScenarioEvalResult[] = [];
	for (const sc of scenarios) {
		const dir = mkdtempSync(join(tmpdir(), `pi-eval-${sc.name}-`));
		console.log(`\n▶ Running [${label}] scenario: ${sc.name} in ${dir}`);
		try {
			const { prompt, check } = sc.setup(dir);
			const scenarioTimeoutMs = sc.name === "swarm-build" || sc.name === "subagent-review-gate" ? 360_000 : 240_000;
			const run = await runPiJson({ cwd: dir, prompt, thinking: "medium", timeoutMs: scenarioTimeoutMs });
			const board = inspectSwarmBoards(dir);
			const oracle = check(run.finalAnswer);
			const scored = scoreScenario(sc.name, run, board);
			const totalPrompt = run.parentInputTokens + run.parentCacheReadTokens;
			const apcHitPct = totalPrompt > 0 ? Math.round((run.parentCacheReadTokens / totalPrompt) * 100) : 0;

			const res: ScenarioEvalResult = {
				scenario: sc.name,
				label,
				passedOracle: oracle.ok,
				oracleDetail: oracle.detail,
				routingScore: scored.routingScore,
				routingNotes: scored.routingNotes,
				contextDisciplineScore: scored.contextScore,
				contextNotes: scored.contextNotes,
				durationMs: run.durationMs,
				exitCode: run.exitCode,
				parentTurns: run.parentTurns,
				parentPeakContext: run.parentPeakContext,
				parentInputTokens: run.parentInputTokens,
				parentCacheReadTokens: run.parentCacheReadTokens,
				parentOutputTokens: run.parentOutputTokens,
				parentApcHitPct: apcHitPct,
				toolCounts: run.toolCounts,
				directNoisyReads: run.directNoisyReads,
				subagentCalls: run.toolCounts.subagent ?? 0,
				swarmInitCalls: run.toolCounts.swarm_init ?? 0,
				swarmSpawnCalls: run.toolCounts.swarm_spawn ?? 0,
				swarmVerifyCalls: run.toolCounts.swarm_verify ?? 0,
				swarmMergeCalls: run.toolCounts.swarm_merge_worktree ?? 0,
				boardPosts: board.posts,
				boardCitations: board.citations,
				boardVerifications: board.verifications,
				boardPassedVerifications: board.passedVerifications,
				finalAnswerPreview: run.finalAnswer.slice(0, 300),
				toolSequence: run.toolSequence,
				stderrTail: run.stderrTail,
			};
			results.push(res);
			console.log(
				`  ${res.passedOracle ? "✓ PASS" : "✗ FAIL"} | routing=${res.routingScore}/100 | ctx=${res.contextDisciplineScore}/100 | ${(res.durationMs / 1000).toFixed(1)}s | peakCtx=${res.parentPeakContext} | APC=${res.parentApcHitPct}% | tools=${JSON.stringify(res.toolCounts)}`,
			);
			console.log(`  oracle: ${res.oracleDetail}`);
			console.log(`  notes: ${[...res.routingNotes, ...res.contextNotes].join(" ; ")}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const passedCount = results.filter((r) => r.passedOracle).length;
	const report: EvalRunReport = {
		label,
		timestamp: new Date().toISOString(),
		model: "deepseek-local/deepseek-v4.1-flash",
		scenarios: results,
		summary: {
			oraclePassRate: `${passedCount}/${results.length}`,
			avgRoutingScore: Math.round(results.reduce((s, r) => s + r.routingScore, 0) / Math.max(1, results.length)),
			avgContextScore: Math.round(
				results.reduce((s, r) => s + r.contextDisciplineScore, 0) / Math.max(1, results.length),
			),
			totalDurationSec: Number((results.reduce((s, r) => s + r.durationMs, 0) / 1000).toFixed(1)),
		},
	};

	mkdirSync(RESULTS_DIR, { recursive: true });
	const outPath = join(RESULTS_DIR, `${label}.json`);
	writeFileSync(outPath, JSON.stringify(report, null, 2), "utf-8");
	console.log(`\nSaved report: ${outPath}`);
	console.log(
		`SUMMARY [${label}]: oracle=${report.summary.oraclePassRate} | avgRouting=${report.summary.avgRoutingScore}/100 | avgContext=${report.summary.avgContextScore}/100 | total=${report.summary.totalDurationSec}s`,
	);
	return report;
}

function compareReports(pathA: string, pathB: string): void {
	const a = JSON.parse(readFileSync(pathA, "utf-8")) as EvalRunReport;
	const b = JSON.parse(readFileSync(pathB, "utf-8")) as EvalRunReport;
	console.log(`\n=== COMPARISON: ${a.label} vs ${b.label} ===`);
	for (const scA of a.scenarios) {
		const scB = b.scenarios.find((s) => s.scenario === scA.scenario);
		if (!scB) continue;
		console.log(
			`${scA.scenario.padEnd(20)} | oracle: ${scA.passedOracle ? "PASS" : "FAIL"} -> ${scB.passedOracle ? "PASS" : "FAIL"} | routing: ${scA.routingScore} -> ${scB.routingScore} | ctx: ${scA.contextDisciplineScore} -> ${scB.contextDisciplineScore} | peakCtx: ${scA.parentPeakContext} -> ${scB.parentPeakContext} | time: ${(scA.durationMs / 1000).toFixed(1)}s -> ${(scB.durationMs / 1000).toFixed(1)}s`,
		);
	}
	console.log(
		`OVERALL              | oracle: ${a.summary.oraclePassRate} -> ${b.summary.oraclePassRate} | routing: ${a.summary.avgRoutingScore} -> ${b.summary.avgRoutingScore} | ctx: ${a.summary.avgContextScore} -> ${b.summary.avgContextScore} | time: ${a.summary.totalDurationSec}s -> ${b.summary.totalDurationSec}s`,
	);
}

// CLI dispatch
const cliArgs = process.argv.slice(2);
const compareIdx = cliArgs.indexOf("--compare");
if (compareIdx >= 0 && cliArgs[compareIdx + 1] && cliArgs[compareIdx + 2]) {
	compareReports(cliArgs[compareIdx + 1]!, cliArgs[compareIdx + 2]!);
} else {
	const labelIdx = cliArgs.indexOf("--label");
	const label = (labelIdx >= 0 && cliArgs[labelIdx + 1]) || "baseline";
	const onlyIdx = cliArgs.indexOf("--only");
	const only = onlyIdx >= 0 && cliArgs[onlyIdx + 1] ? cliArgs[onlyIdx + 1]!.split(",") : undefined;
	await runSuite(label, only);
}
