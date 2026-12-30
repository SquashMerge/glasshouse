import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { type ClickHouseClient, parseError } from "@clickhouse/client";
import { clickHouseDateTime } from "./clickhouse-datetime.js";
import {
	discoveryCandidates,
	discoverySettings,
	logicalObservations,
} from "./logical-traces.js";
import {
	readUsage,
	tokenFields,
	usageEvidenceColumns,
} from "./observation-evidence-read.js";
import { traceTime, traceUTC } from "./trace-cursor.js";
import { discoveryValue } from "./trace-discovery.js";
import {
	summarizeUsage,
	type UsageRow,
	usageProjection,
} from "./trace-usage.js";

type Scope = {
	organization_id: string;
	project_id: string;
	session_id: string;
	time_from: string;
	time_to: string;
};

const limits = {
	candidates: Number(discoverySettings.max_rows_in_set),
	observations: 10_000,
	deadlineMs: discoverySettings.max_execution_time * 1000,
};
const resultBytes = 16 * 1024 * 1024;
const zeroTraceKey = "00000000000000000000000000000000";
const origin = {
	schema_version: 1,
	source: "trace_derived",
	scope: "retained_session_window",
	attribution_policy_version: 1,
} as const;
type Reason = "budget_exceeded" | "resource_exhausted" | "deadline_exceeded";
type Coverage = ReturnType<typeof summarizeUsage>;
type SessionUsage = typeof origin & { read_started_at: string } & (
		| ({ status: "available" | "no_measurement" } & Coverage)
		| { status: "unavailable"; reason: Reason }
	);

function statement(
	{ organization_id, project_id, session_id, time_from, time_to }: Scope,
	{ candidates, observations }: typeof limits,
) {
	if (!organization_id?.trim() || !project_id?.trim())
		throw new Error("Session usage scope is required");
	if (typeof session_id !== "string" || !discoveryValue.test(session_id))
		throw new Error("Invalid session label");
	if (
		!traceTime.safeParse(time_from).success ||
		!traceTime.safeParse(time_to).success
	)
		throw new Error("Invalid session window");
	const span = Date.parse(traceUTC(time_to)) - Date.parse(traceUTC(time_from));
	if (!Number.isFinite(span) || span < 0 || span > 7 * 86_400_000)
		throw new Error("Invalid session window");
	const params = {
		organization_id,
		project_id,
		time_from: clickHouseDateTime(time_from),
		time_to: clickHouseDateTime(time_to),
		projected: `attr.session.id=${session_id}`,
		candidate_limit: candidates + 1,
		limit: observations + 1,
	};
	const hits = discoveryCandidates([`session_id=${session_id}`], params);
	// The set throws on the lookahead Trace. Do not filter the winning rows:
	// even outside this window a parent or descendant can veto independence.
	const history = logicalObservations(
		`AND trace_id IN (${hits.query} GROUP BY trace_id LIMIT {candidate_limit: UInt32})`,
		"session-usage",
	);
	const query = `SELECT
		if(match(trace_id, '^[0-9a-f]{32}$'), trace_id, '') AS trace_key,
		toUInt8(trace_id != '${zeroTraceKey}' AND agreed AND session_attribution_version = 1
			AND indexOf(['span_dot','span_underscore','resource_dot','resource_underscore'], toString(session_attribution_state)) > 0
			AND ${hits.predicate}
			AND arrayFilter(t -> startsWith(t, 'session_id='), discovery) = [{label0: String}]
			AND arrayFilter(t -> startsWith(t, 'attr.session.id='), discovery) =
				if(session_attribution_state = 'span_dot', [{projected: String}], [])) AS matched,
		${usageProjection}
	FROM ${history}
	LIMIT {limit: UInt32} FORMAT JSON`;
	return { query, params };
}

// In the pinned client only exec exposes raw bytes (including error bodies),
// but unlike query it doesn't move bind parameters out of the URL for us.
async function bindings(query: string, params: Record<string, unknown>) {
	const form = new FormData();
	form.set("query", query);
	for (const [key, value] of Object.entries(params))
		form.set(`param_${key}`, String(value));
	const body = new Response(form);
	return {
		http_headers: { "Content-Type": body.headers.get("content-type")! },
		values: Readable.from([await body.text()]),
	};
}

class Overflow extends Error {}

async function readBody(stream: Readable, signal: AbortSignal) {
	let bytes = Buffer.alloc(0);
	let size = 0;
	const abort = () => stream.destroy(new Error("Cancelled"));
	const consume = (chunk: Buffer) => {
		if (!(chunk instanceof Uint8Array)) {
			stream.destroy(new Error("Invalid stream"));
			return;
		}
		const next = size + chunk.byteLength;
		if (next > resultBytes) {
			stream.destroy(new Overflow());
			return;
		}
		if (next > bytes.length) {
			const capacity = Math.min(resultBytes, Math.max(next, bytes.length * 2));
			const grown = Buffer.allocUnsafe(capacity);
			bytes.copy(grown, 0, 0, size);
			bytes = grown;
		}
		bytes.set(chunk, size);
		size = next;
	};
	// The driver's signal listener ends at headers. Await actual settlement
	// even on abort or overflow, before releasing the caller's read fence.
	const done = finished(stream, { cleanup: true, writable: false });
	signal.addEventListener("abort", abort, { once: true });
	try {
		if (signal.aborted) abort();
		else stream.on("data", consume);
		await done;
		signal.throwIfAborted();
		if (!stream.readableEnded) throw new Error("Incomplete stream");
		return new TextDecoder("utf-8", { fatal: true }).decode(
			bytes.subarray(0, size),
		);
	} finally {
		signal.removeEventListener("abort", abort);
		stream.off("data", consume);
	}
}

type Row = UsageRow & { trace_key: string; matched: 0 | 1 };
const link = (id: unknown) =>
	typeof id === "string" && (id === "" || /^[a-f0-9]{16}$/.test(id));

function summarize(
	text: string,
	bounds: typeof limits,
	resultRows: string | undefined,
) {
	const body = JSON.parse(text);
	if (
		!Array.isArray(body?.data) ||
		"exception" in body ||
		body.rows !== body.data.length ||
		body.rows_before_limit_at_least !== body.rows ||
		(resultRows !== undefined && resultRows !== String(body.rows))
	)
		throw new Error("Incomplete result");
	if (body.rows > bounds.observations) throw new Overflow();
	const traces = new Map<string, Row[]>();
	for (const row of body.data as Row[]) {
		if (
			typeof row.trace_key !== "string" ||
			!/^[a-f0-9]{32}$/.test(row.trace_key) ||
			(row.trace_key === zeroTraceKey && row.matched !== 0) ||
			!link(row.id) ||
			!(row.parent === null || link(row.parent)) ||
			!(row.matched === 0 || row.matched === 1) ||
			!usageEvidenceColumns.every((key) => Object.hasOwn(row, key)) ||
			!tokenFields.every((field) => {
				const value = row[`usage_${field}`];
				return value === null || typeof value === "string";
			}) ||
			(row.usage_version === 0
				? row.usage_invocation !== "unknown" ||
					tokenFields.some(
						(field) =>
							row[`usage_${field}_state`] !== "unknown" ||
							row[`usage_${field}`] !== null,
					)
				: !readUsage(row))
		)
			throw new Error("Invalid row");
		const rows = traces.get(row.trace_key) ?? [];
		rows.push(row);
		traces.set(row.trace_key, rows);
		if (traces.size > bounds.candidates) throw new Overflow();
	}
	// Retained all-zero Trace IDs can occur in accepted telemetry. Keep those
	// rows in both budgets, but never use that identity to group contributions.
	traces.delete(zeroTraceKey);
	return summarizeUsage(traces.values(), (row) => row.matched === 1);
}

function classify(error: unknown): Reason | undefined {
	if (error instanceof Overflow) return "budget_exceeded";
	if (!(error instanceof Error)) return;
	if ("type" in error) {
		switch (error.type) {
			case "TOO_MANY_ROWS":
			case "TOO_MANY_BYTES":
			case "TOO_MANY_ROWS_OR_BYTES":
			case "SET_SIZE_LIMIT_EXCEEDED":
				return "budget_exceeded";
			case "MEMORY_LIMIT_EXCEEDED":
			case "QUOTA_EXCEEDED":
			case "TOO_MANY_SIMULTANEOUS_QUERIES":
				return "resource_exhausted";
			case "TIMEOUT_EXCEEDED":
				return "deadline_exceeded";
		}
		return;
	}
	if (
		"code" in error
			? error.code === "ETIMEDOUT"
			: error.name === "Error" && error.message === "Timeout error."
	)
		return "deadline_exceeded";
}

export async function readSessionUsage(
	client: Pick<ClickHouseClient, "exec">,
	scope: Scope,
	signal: AbortSignal,
	overrides: Partial<typeof limits> = {},
): Promise<SessionUsage> {
	signal.throwIfAborted();
	const bounds = { ...limits, ...overrides };
	for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
		const value = bounds[key];
		if (!Number.isInteger(value) || value < 1 || value > limits[key])
			throw new Error("Invalid session usage limit");
	}
	const { query, params } = statement(scope, bounds);
	const start = { ...origin, read_started_at: new Date().toISOString() };
	const deadline = new AbortController();
	const abort_signal = AbortSignal.any([signal, deadline.signal]);
	const end = performance.now() + bounds.deadlineMs;
	const timer = setTimeout(() => deadline.abort(), bounds.deadlineMs);
	try {
		const body = await bindings(query, params);
		abort_signal.throwIfAborted();
		const result = await client.exec({
			query: "",
			...body,
			abort_signal,
			ignore_error_response: true,
			clickhouse_settings: {
				...discoverySettings,
				session_timezone: "UTC",
				max_rows_in_set: String(bounds.candidates),
				max_bytes_in_set: "16777216",
				max_memory_usage: "268435456",
				max_rows_to_group_by: String(params.limit),
				group_by_overflow_mode: "throw",
				max_result_rows: String(params.limit),
				max_result_bytes: String(resultBytes),
				result_overflow_mode: "throw",
				exact_rows_before_limit: 1,
				output_format_json_quote_64bit_integers: 1,
			},
		});
		const text = await readBody(result.stream, abort_signal);
		const code = result.response_headers["x-clickhouse-exception-code"];
		if (code !== undefined || result.http_status_code !== 200) {
			const error = parseError(text);
			if (code && "code" in error && code === error.code) throw error;
			throw new Error("Datastore error");
		}
		const coverage = summarize(text, bounds, result.summary?.result_rows);
		if (performance.now() >= end) deadline.abort();
		abort_signal.throwIfAborted();
		return {
			...start,
			status: coverage.contributing ? "available" : "no_measurement",
			...coverage,
		};
	} catch (error) {
		signal.throwIfAborted();
		const reason = deadline.signal.aborted
			? "deadline_exceeded"
			: classify(error);
		if (reason) return { ...start, status: "unavailable", reason };
		throw new Error("Session usage read failed");
	} finally {
		clearTimeout(timer);
	}
}
