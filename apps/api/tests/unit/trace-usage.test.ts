import { expect, it, mock } from "bun:test";
import type { ClickHouseClient } from "@clickhouse/client";
import { logicalObservations } from "../../src/db/logical-traces";
import { observationUsage, usageColumns } from "../../src/db/observation-usage";
import {
	MAX_TRACE_USAGE_OBSERVATIONS,
	readTraceUsage,
} from "../../src/db/trace-usage";
import { TraceUsage } from "../../src/schemas/traces";

const scope = {
	organization_id: "org-a",
	project_id: "project-a",
	trace_id: "a".repeat(32),
};
const signal = new AbortController().signal;
const id = (n: number) => n.toString(16).padStart(16, "0");
const columns = usageColumns(
	observationUsage(
		{
			kind: 3,
			attributes: [
				{ key: "openinference.span.kind", value: { stringValue: "LLM" } },
				{ key: "llm.token_count.prompt", value: { intValue: "17" } },
				{ key: "llm.token_count.total", value: { intValue: 0 } },
			],
		},
		new Set(),
	),
);
const call = (n: number, parent: string | null = null) => ({
	...columns,
	id: id(n),
	parent,
});

type Request = Parameters<ClickHouseClient["query"]>[0];
function fixture(data: unknown[], extra = {}) {
	const query = mock(async (_request: Request) => ({
		json: async () => ({ data, rows: data.length, ...extra }),
	}));
	return { client: { query } as unknown as ClickHouseClient, query };
}
async function summary(data: unknown[]) {
	const usage = await readTraceUsage(fixture(data).client, scope, signal);
	expect(TraceUsage.parse(usage)).toEqual(usage);
	if (usage.status !== "available")
		throw new Error("Unexpected budget failure");
	return usage;
}

it("uses one full REST ranking key with only topology and report scalars returned", async () => {
	const { client, query } = fixture([]);
	await readTraceUsage(client, scope, signal);
	expect(query).toHaveBeenCalledTimes(1);
	const [request] = query.mock.calls[0]!;
	const limit = MAX_TRACE_USAGE_OBSERVATIONS + 1;
	expect(request.query_params).toEqual({ ...scope, limit });
	expect(request.clickhouse_settings).toMatchObject({
		max_rows_to_read: "500000",
		max_bytes_to_read: "268435456",
		max_execution_time: 10,
		max_rows_to_group_by: String(limit),
		max_memory_usage: "268435456",
		max_result_bytes: "16777216",
		max_result_rows: String(limit),
		read_overflow_mode: "throw",
		group_by_overflow_mode: "throw",
		result_overflow_mode: "throw",
		timeout_overflow_mode: "throw",
		wait_end_of_query: 1,
		output_format_json_quote_64bit_integers: 1,
	});
	const sql = request.query;
	expect(sql).toContain(
		"FROM observations WHERE organization_id = {organization_id: String} AND project_id = {project_id: String} AND trace_id = {trace_id: String}\n",
	);
	expect(sql).toContain("LIMIT {limit: UInt32}");
	expect(sql.match(/argMin\(/g)).toHaveLength(1);
	expect(sql).not.toMatch(/cursor|observation_ids|scores_summary|\*/);
	const key = /tuple\(empty\(span_rank\).* AS chosen/.exec(
		logicalObservations("", "rest-detail"),
	)![0];
	expect(sql).toContain(key);
	expect(sql.replace(key, "")).not.toMatch(
		/input_text|output_text|metadata|otlp|retained_text|discovery|model|name/,
	);
});

it("rejects missing scope or an increased cap before dispatch", async () => {
	const { client, query } = fixture([]);
	for (const key of Object.keys(scope)) {
		await expect(
			readTraceUsage(client, { ...scope, [key]: "" }, signal),
		).rejects.toThrow("scope");
	}
	for (const cap of [
		0,
		-1,
		0.5,
		Number.NaN,
		MAX_TRACE_USAGE_OBSERVATIONS + 1,
	]) {
		await expect(readTraceUsage(client, scope, signal, cap)).rejects.toThrow(
			"limit",
		);
	}
	expect(query).not.toHaveBeenCalled();
});

it("sums exact reported values even above UInt64 and retains zero, missing and partial coverage", async () => {
	const max = BigInt(Number.MAX_SAFE_INTEGER);
	const rows = Array.from({ length: MAX_TRACE_USAGE_OBSERVATIONS }, (_, i) => ({
		...call(i + 1),
		usage_input_tokens: max.toString(),
	}));
	const result = await summary(rows);
	expect(result.input_tokens.reported_sum).toBe(
		String(max * BigInt(rows.length)),
	);
	expect(result.total_tokens.reported_sum).toBe("0");
	expect(result.output_tokens.reported_sum).toBeNull();
	const mixed = await summary([
		call(1),
		...(["absent", "invalid", "conflict", "duplicate"] as const).map(
			(state, i) => ({
				...call(i + 2),
				usage_input_tokens: null,
				usage_input_tokens_state: state,
				usage_total_tokens: null,
				usage_total_tokens_state: "absent",
			}),
		),
	]);
	expect(mixed.contributing).toBe(1);
	expect(mixed.input_tokens).toEqual({
		eligible: 5,
		contributing: 1,
		absent: 1,
		invalid: 1,
		conflict: 1,
		duplicate: 1,
		ambiguous: 0,
		reported_sum: "17",
	});
});

it("rejects an entire malformed report rather than cherry-picking fields or raw metadata", async () => {
	const invalid = [
		{ usage_version: 0 },
		{ usage_version: 2 },
		{ usage_invocation: "private" },
		{ usage_input_tokens_state: "llm.token_count.total" },
		{ usage_total_tokens_state: "absent" },
		{ usage_output_tokens: "0" },
		...["", "-1", "1e1", "1.2", " 1", "9007199254740992", 0.5, null, false].map(
			(usage_input_tokens) => ({ usage_input_tokens }),
		),
	];
	const result = await summary(
		invalid.map((override, i) => ({
			...call(i + 1),
			...override,
			metadata: "private",
			otlp: "private",
			type: "generation",
			model: "private",
		})),
	);
	expect(result.unknown).toBe(invalid.length);
	expect(result.eligible).toBe(0);
	expect(result.total_tokens.reported_sum).toBeNull();
	expect(JSON.stringify(result)).not.toContain("private");
});

it("resolves deep reversed paths iteratively and withholds every nested confirmation", async () => {
	const rows = Array.from({ length: MAX_TRACE_USAGE_OBSERVATIONS }, (_, i) => ({
		...call(i + 1, i ? id(i) : null),
		usage_invocation:
			i === 0 || i >= MAX_TRACE_USAGE_OBSERVATIONS - 2
				? "confirmed"
				: "unproven",
	}));
	const result = await summary(rows.reverse());
	expect(result.eligible).toBe(3);
	expect(result.ambiguous).toBe(3);
	expect(result.input_tokens.reported_sum).toBeNull();
});

it("never treats a broken, unsupported, cyclic or invalid path as an independent call", async () => {
	const result = await summary([
		{ ...call(1), usage_version: 2 },
		call(2, id(1)),
		call(3, id(3)),
		call(4, id(5)),
		call(5, id(4)),
		call(6, id(4)),
		call(7, id(99)),
		call(8, ""),
		call(9),
		{ ...call(10, id(9)), id: "" },
		call(0),
		call(11, id(0)),
	]);
	expect(result.eligible).toBe(11);
	expect(result.ambiguous).toBe(11);
	expect(result.contributing).toBe(0);
});

it("withholds a confirmed ancestor at a nonlinkable wrapper without masking another root", async () => {
	for (const [wrapper, invocation] of [
		[id(0), "excluded"],
		["", "unproven"],
	] as const) {
		const result = await summary([
			call(2, wrapper),
			{ ...call(3), usage_input_tokens: "7" },
			{ ...columns, id: wrapper, parent: id(1), usage_invocation: invocation },
			call(1),
		]);
		const confirmed = { eligible: 3, ambiguous: 2, contributing: 1 };
		expect(result).toMatchObject({
			...confirmed,
			[invocation]: 1,
			input_tokens: { ...confirmed, reported_sum: "7" },
			total_tokens: { ...confirmed, reported_sum: "0" },
			output_tokens: {
				...confirmed,
				contributing: 0,
				absent: 1,
				reported_sum: null,
			},
		});
	}
});

it("never publishes a truncated, duplicate or failed result", async () => {
	for (const extra of [
		{ rows: 2 },
		{ rows_before_limit_at_least: 2 },
		{ exception: "private" },
	]) {
		await expect(
			readTraceUsage(fixture([call(1)], extra).client, scope, signal),
		).rejects.toThrow("Incomplete");
	}
	await expect(
		readTraceUsage(fixture([call(1), call(1)]).client, scope, signal),
	).rejects.toThrow("Duplicate");
	const result = await readTraceUsage(
		fixture([call(1), call(2)]).client,
		scope,
		signal,
		1,
	);
	expect(TraceUsage.parse(result).status).toBe("unavailable");
	expect(result).not.toHaveProperty("observations");
});

it("maps only quota and deadline errors to unavailable, without diagnostics", async () => {
	for (const error of [
		...[
			"TOO_MANY_ROWS",
			"TOO_MANY_BYTES",
			"TIMEOUT_EXCEEDED",
			"MEMORY_LIMIT_EXCEEDED",
			"QUOTA_EXCEEDED",
		].map((type) => Object.assign(new Error("private"), { type })),
		Object.assign(new Error("private"), { code: "ETIMEDOUT" }),
		new Error("Timeout error."),
	]) {
		const { client, query } = fixture([]);
		query.mockRejectedValueOnce(error);
		const usage = await readTraceUsage(client, scope, signal);
		expect(TraceUsage.parse(usage)).toMatchObject({
			status: "unavailable",
			reason: "budget_exceeded",
		});
		expect(JSON.stringify(usage)).not.toContain("private");
	}
	const { client, query } = fixture([]);
	query.mockRejectedValueOnce(new Error("unknown timeout"));
	await expect(readTraceUsage(client, scope, signal)).rejects.toThrow(
		"unknown timeout",
	);
});

it("propagates caller cancellation before dispatch and while consuming the body", async () => {
	const source = new AbortController();
	const close = mock(() => {});
	const query = mock(async (request: Request) => ({
		close,
		json: async () => {
			source.abort(new Error("caller cancelled"));
			expect(request.abort_signal?.aborted).toBe(true);
			throw Object.assign(new Error("private"), { type: "TIMEOUT_EXCEEDED" });
		},
	}));
	const client = { query } as unknown as ClickHouseClient;
	for (let i = 0; i < 2; i++) {
		await expect(readTraceUsage(client, scope, source.signal)).rejects.toThrow(
			"caller cancelled",
		);
	}
	expect(query).toHaveBeenCalledTimes(1);
	expect(close).toHaveBeenCalledTimes(1);
});
