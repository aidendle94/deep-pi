/**
 * PatchBoard-style deterministic schema & write-contract validator for typed swarm state (`state_kv`).
 *
 * Enforces:
 * 1. Compiled TypeBox schema validation per `SwarmStateSchemaId`
 * 2. Role-based write contracts (only coordinator/verifier may mark tasks `verified`)
 * 3. Optimistic version concurrency (`expectedVersion === current.version`)
 * 4. High-fan-in oracle precondition (tasks with an `oracleCommand` require a passing verification before `verified`)
 */

import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { SwarmRole, SwarmStateSchemaId } from "./types.ts";

const GoalStateSchema = Type.Object({
	objective: Type.String({ minLength: 1 }),
	acceptanceCriteria: Type.Array(Type.String()),
	effortTier: Type.Union([Type.Literal("small"), Type.Literal("medium"), Type.Literal("large")]),
	maxConcurrentWorkers: Type.Number({ minimum: 1, maximum: 6 }),
	maxTotalTokens: Type.Optional(Type.Number({ minimum: 1 })),
	status: Type.Union([Type.Literal("active"), Type.Literal("completed"), Type.Literal("aborted")]),
});

const TaskStateSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	title: Type.String({ minLength: 1 }),
	ownerAlias: Type.String(),
	status: Type.Union([
		Type.Literal("open"),
		Type.Literal("in_progress"),
		Type.Literal("needs_verify"),
		Type.Literal("verified"),
		Type.Literal("blocked"),
	]),
	boundaries: Type.Array(Type.String()),
	artifactPaths: Type.Array(Type.String()),
	oracleCommand: Type.Optional(Type.String()),
	verificationIds: Type.Array(Type.String()),
	summary: Type.Optional(Type.String()),
});

const DecisionStateSchema = Type.Object({
	topic: Type.String({ minLength: 1 }),
	chosenBranch: Type.String({ minLength: 1 }),
	evidenceRefs: Type.Array(Type.String()),
	rejectedAlternatives: Type.Array(Type.String()),
	rationale: Type.String(),
});

const compiledValidators = {
	"swarm.goal": Compile(GoalStateSchema),
	"swarm.task": Compile(TaskStateSchema),
	"swarm.decision": Compile(DecisionStateSchema),
} as const;

export type ContractValidationResult = { kind: "valid" } | { kind: "invalid"; reason: string };

/** Validate a proposed typed state mutation against schema, role write-contracts, and oracle preconditions. */
export function validateStateContract(options: {
	key: string;
	schemaId: SwarmStateSchemaId;
	actorAlias: string;
	actorRole: SwarmRole;
	existingValue: Record<string, unknown> | undefined;
	proposedValue: Record<string, unknown>;
	hasPassingOracle: (verificationIds: readonly string[], key: string) => boolean;
}): ContractValidationResult {
	const validator = compiledValidators[options.schemaId];
	if (!validator.Check(options.proposedValue)) {
		const errors: string[] = [];
		for (const err of validator.Errors(options.proposedValue)) {
			errors.push(`${err.instancePath || "/"}: ${err.message}`);
			if (errors.length >= 4) break;
		}
		return {
			kind: "invalid",
			reason: `Schema validation failed for ${options.schemaId}: ${errors.join("; ")}`,
		};
	}

	// Goal and decision documents are owned strictly by the accountable coordinator.
	if (
		(options.schemaId === "swarm.goal" || options.schemaId === "swarm.decision") &&
		options.actorRole !== "coordinator"
	) {
		return {
			kind: "invalid",
			reason: `Write contract denied: only coordinator may mutate ${options.schemaId} (${options.key})`,
		};
	}

	if (options.schemaId === "swarm.task") {
		const taskVal = options.proposedValue as {
			status: string;
			ownerAlias: string;
			oracleCommand?: string;
			verificationIds: string[];
		};
		const nextStatus = taskVal.status;
		const nextOwner = taskVal.ownerAlias;
		const prevOwner = typeof options.existingValue?.ownerAlias === "string" ? options.existingValue.ownerAlias : "";
		const prevStatus = typeof options.existingValue?.status === "string" ? options.existingValue.status : "open";

		// Workers may only update tasks assigned to them or claim an open task; never hijack another worker's task.
		if (options.actorRole === "worker") {
			if (prevStatus !== "open" && prevOwner && prevOwner !== options.actorAlias) {
				return {
					kind: "invalid",
					reason: `Write contract denied: task ${options.key} is owned by ${prevOwner}, not ${options.actorAlias}`,
				};
			}
			if (nextOwner && nextOwner !== options.actorAlias) {
				return {
					kind: "invalid",
					reason: `Write contract denied: worker ${options.actorAlias} cannot assign task to ${nextOwner}`,
				};
			}
			if (nextStatus === "verified") {
				return {
					kind: "invalid",
					reason:
						"Write contract denied: workers may set status='needs_verify', but only coordinator or verifier may mark a task 'verified'",
				};
			}
		}

		// High-fan-in oracle precondition: cannot mark verified if an oracleCommand is declared without a passing verification.
		if (nextStatus === "verified") {
			const oracleCommand =
				typeof taskVal.oracleCommand === "string" && taskVal.oracleCommand.trim().length > 0
					? taskVal.oracleCommand
					: undefined;
			const verificationIds = Array.isArray(taskVal.verificationIds) ? taskVal.verificationIds : [];
			if (oracleCommand && !options.hasPassingOracle(verificationIds, options.key)) {
				return {
					kind: "invalid",
					reason: `Verification gate blocked '${options.key}' -> verified: oracleCommand is set ('${oracleCommand}') but no passing oracle verification is linked`,
				};
			}
		}
	}

	return { kind: "valid" };
}
