import type { ClickHouseClient } from "@clickhouse/client";
import type { TraceUsage } from "../schemas/traces.js";
import { discoverySettings, logicalObservations } from "./logical-traces.js";
import {
	type ObservationEvidenceRow,
	readUsage,
	tokenFields,
	usageEvidenceColumns,
} from "./observation-evidence-read.js";

export const MAX_TRACE_USAGE_OBSERVATIONS = 10_000;

type Scope = { organization_id: string; project_id: string; trace_id: string };
export type UsageRow = ObservationEvidenceRow & {
	id: string;
	parent: string | null;
};
type Report = NonNullable<ReturnType<typeof readUsage>>;

// Only null identifies a root. Malformed legacy identifiers become a non-linkable
// sentinel, never an unbounded string, a clipped identifier or a new root.
export const usageProjection = `
	if(match(observation_id, '^[0-9a-f]{16}$'), observation_id, '') AS id,
	if(isNull(parent_observation_id), NULL,
		if(match(parent_observation_id, '^[0-9a-f]{16}$'), parent_observation_id, '')) AS parent,
	${usageEvidenceColumns.join(", ")}`;
const query = `SELECT${usageProjection}
FROM ${logicalObservations("AND trace_id = {trace_id: String}", "trace-usage")}
LIMIT {limit: UInt32}`;

type Node = { id: string; report: Report | undefined; parent: string | null };

function independentCalls(nodes: Node[]) {
	const children = new Map<string | null, Node[]>();
	const ids = new Set<string>();
	for (const node of nodes) {
		const { id, parent } = node;
		if (id && ids.has(id)) throw new Error("Duplicate canonical Observation");
		ids.add(id);
		const siblings = children.get(parent) ?? [];
		siblings.push(node);
		children.set(parent, siblings);
	}

	// Visit only rooted paths. Cycles and unresolved parents stay withheld.
	// Carry the nearest confirmation across wrappers and withhold BOTH ends
	// of any nested pair. Unknown evidence cannot certify a clear ancestry.
	const independent = new Set<Report>();
	const paths: {
		parent: string | null;
		ancestor?: Report;
		unknown: boolean;
	}[] = [{ parent: null, unknown: false }];
	while (paths.length) {
		const { parent, ancestor, unknown } = paths.pop()!;
		for (const { id, report } of children.get(parent) ?? []) {
			const call = report?.invocation === "confirmed" ? report : undefined;
			// A non-linkable wrapper can hide a nested confirmation.
			if (ancestor && (call || !id)) independent.delete(ancestor);
			if (!id) continue;
			if (call && !ancestor && !unknown) independent.add(call);
			paths.push({
				parent: id,
				ancestor: call ?? ancestor,
				unknown: unknown || !report,
			});
		}
	}

	return independent;
}

export function summarizeUsage<Row extends UsageRow>(
	traces: Iterable<Row[]>,
	matches: (row: Row) => boolean,
) {
	const counts = {
		observations: 0,
		excluded: 0,
		unproven: 0,
		unknown: 0,
		eligible: 0,
	};
	let ambiguous = 0;
	const independent: Report[] = [];
	for (const rows of traces) {
		const nodes = rows.map((row) => ({
			row,
			id: row.id === "0000000000000000" ? "" : row.id,
			parent: row.parent,
			report: readUsage(row),
		}));
		const calls = independentCalls(nodes);
		for (const { row, report } of nodes) {
			if (!matches(row)) continue;
			counts.observations++;
			if (report?.invocation === "confirmed") {
				counts.eligible++;
				if (calls.has(report)) independent.push(report);
				else ambiguous++;
			} else counts[report?.invocation ?? "unknown"]++;
		}
	}
	const contributors = new Set<Report>();
	function coverage(field: (typeof tokenFields)[number]) {
		const facts = {
			contributing: 0,
			absent: 0,
			invalid: 0,
			duplicate: 0,
			conflict: 0,
		};
		let sum = 0n;
		for (const report of independent) {
			const fact = report[field];
			if (fact.status === "reported") {
				contributors.add(report);
				facts.contributing++;
				sum += BigInt(fact.count);
			} else facts[fact.status]++;
		}
		return {
			reported_sum: facts.contributing ? sum.toString() : null,
			eligible: counts.eligible,
			ambiguous,
			...facts,
		};
	}
	const fields = {} as Record<
		(typeof tokenFields)[number],
		ReturnType<typeof coverage>
	>;
	for (const field of tokenFields) fields[field] = coverage(field);
	return {
		...counts,
		ambiguous,
		contributing: contributors.size,
		...fields,
	};
}

const budgetErrors = new Set([
	"TOO_MANY_ROWS",
	"TOO_MANY_BYTES",
	"TOO_MANY_ROWS_OR_BYTES",
	"MEMORY_LIMIT_EXCEEDED",
	"TIMEOUT_EXCEEDED",
	"QUOTA_EXCEEDED",
]);

function exceededBudget(error: unknown) {
	if (!(error instanceof Error)) return false;
	if ("type" in error) return budgetErrors.has(String(error.type));
	if ("code" in error) return error.code === "ETIMEDOUT";
	return error.name === "Error" && error.message === "Timeout error.";
}

export async function readTraceUsage(
	client: ClickHouseClient,
	{ organization_id, project_id, trace_id }: Scope,
	signal: AbortSignal,
	cap = MAX_TRACE_USAGE_OBSERVATIONS,
): Promise<TraceUsage> {
	signal.throwIfAborted();
	if (!organization_id || !project_id || !trace_id)
		throw new Error("Trace scope is required");
	if (!Number.isInteger(cap) || cap < 1 || cap > MAX_TRACE_USAGE_OBSERVATIONS)
		throw new Error("Invalid trace usage limit");
	const origin = {
		schema_version: 1,
		source: "trace_derived",
		scope: "retained_trace",
		read_started_at: new Date().toISOString(),
	} as const;
	const unavailable = {
		...origin,
		status: "unavailable",
		reason: "budget_exceeded",
	} as const;
	const limit = cap + 1;
	const deadline = new AbortController();
	const abort_signal = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(
		() => deadline.abort(),
		discoverySettings.max_execution_time * 1000,
	);
	let close: (() => void) | undefined;
	try {
		const result = await client.query({
			query,
			query_params: { organization_id, project_id, trace_id, limit },
			abort_signal,
			format: "JSON",
			clickhouse_settings: {
				...discoverySettings,
				max_memory_usage: "268435456",
				max_rows_to_group_by: String(limit),
				group_by_overflow_mode: "throw",
				max_result_rows: String(limit),
				max_result_bytes: "16777216",
				result_overflow_mode: "throw",
				output_format_json_quote_64bit_integers: 1,
			},
		});
		// The client's query abort listener ends at headers. Cover the body too,
		// and require a complete JSON document rather than a prefix of rows.
		close = () => result.close();
		abort_signal.addEventListener("abort", close, { once: true });
		if (abort_signal.aborted) close();
		const body = await result.json<UsageRow>();
		signal.throwIfAborted();
		if (deadline.signal.aborted || body.data.length > cap) return unavailable;
		if (
			body.rows !== body.data.length ||
			(body.rows_before_limit_at_least ?? 0) > body.rows ||
			"exception" in body
		)
			throw new Error("Incomplete trace usage result");
		return {
			...origin,
			status: "available",
			...summarizeUsage([body.data], () => true),
		};
	} catch (error) {
		signal.throwIfAborted();
		if (deadline.signal.aborted || exceededBudget(error)) return unavailable;
		throw error;
	} finally {
		if (close) abort_signal.removeEventListener("abort", close);
		clearTimeout(timer);
	}
}
