import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate.js";
import {
	observationUsage,
	usageColumns,
} from "../../src/db/observation-usage.js";
import { readSessionUsage } from "../../src/db/session-usage.js";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores.js";

const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const config = otlpDisposableDatastores(process.env, database);
const admin = createClient(config.clickhouseAdminOptions);
const ch = createClient(config.clickhouseOptions);
let created = false;

beforeAll(async () => {
	await admin.command({ query: `CREATE DATABASE ${database}` });
	created = true;
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
});

afterAll(async () => {
	try {
		if (created)
			await admin.command({ query: `DROP DATABASE ${database} SYNC` });
	} finally {
		await Promise.all([ch.close(), admin.close()]);
	}
});

const signal = new AbortController().signal;
const scope = (session_id: string) => ({
	organization_id: randomUUID(),
	project_id: randomUUID(),
	session_id,
	time_from: "2026-02-01T00:00:00.001Z",
	time_to: "2026-02-01T01:00:00.002Z",
});
const id = (n: number) => n.toString(16).padStart(16, "0");
const trace = (n: number) => id(n).padStart(32, "0");
const before = "2026-01-31 23:59:59.999";
const legacy = {
	session_attribution_version: 0,
	session_attribution_state: "unknown",
};
function call(
	{ organization_id, project_id, session_id }: ReturnType<typeof scope>,
	n: number,
	input: number,
	label = session_id,
) {
	return {
		organization_id,
		project_id,
		trace_id: trace(1),
		observation_id: id(n),
		start_time: "2026-02-01 00:00:00.001",
		span_rank: "b",
		discovery: [`session_id=${label}`],
		session_attribution_version: 1,
		session_attribution_state: "span_underscore",
		...usageColumns(
			observationUsage(
				{
					kind: 3,
					attributes: [
						{ key: "openinference.span.kind", value: { stringValue: "LLM" } },
						{ key: "llm.token_count.prompt", value: { intValue: input } },
					],
				},
				new Set(),
			),
		),
	};
}
async function persist(values: Record<string, unknown>[]) {
	const result = await ch.insert({
		table: "observations",
		format: "JSONEachRow",
		values,
	});
	expect(result.executed).toBe(true);
}

test("session usage rechecks canonical attribution and both inclusive endpoints within the authorized scope", async () => {
	const selector = scope("Case+A");
	const first = call(selector, 1, 7);
	const last = {
		...call(selector, 2, 3),
		start_time: "2026-02-01 01:00:00.002",
	};
	await persist([
		first,
		last,
		{ ...call(selector, 3, 90), ...legacy },
		{ ...call(selector, 4, 91), session_attribution_state: "unattributed" },
		call(selector, 5, 92, "case+A"),
		call(selector, 6, 93),
		call(selector, 7, 94),
		{ ...call(selector, 8, 95), start_time: "2026-02-01 01:00:00.003" },
		{ ...call(selector, 1, 96), organization_id: randomUUID() },
		{ ...call(selector, 1, 97), project_id: randomUUID() },
	]);
	await persist([
		first,
		{ ...call(selector, 6, 98), span_rank: "a", start_time: before },
		{ ...call(selector, 7, 99, "another"), span_rank: "a" },
	]);
	const rows = await ch.query({
		query: `SELECT observation_id, session_attribution_version, session_attribution_state, usage_input_tokens
			FROM observations WHERE organization_id = {organization_id:String} AND project_id = {project_id:String}
			ORDER BY observation_id`,
		query_params: {
			organization_id: selector.organization_id,
			project_id: selector.project_id,
		},
		clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
		format: "JSONEachRow",
	});
	const stored = await rows.json();
	expect(stored).toHaveLength(11);
	expect(stored[0]).toMatchObject({
		session_attribution_version: 1,
		usage_input_tokens: "7",
	});
	expect(stored[3]).toMatchObject(legacy);
	const result = await readSessionUsage(ch, selector, signal);
	expect(result).toMatchObject({
		observations: 2,
		status: "available",
		eligible: 2,
		unknown: 0,
		contributing: 2,
		input_tokens: { reported_sum: "10" },
		total_tokens: { reported_sum: null, absent: 2 },
	});
});

test("only identical attestations survive complete REST ties in either insert order", async () => {
	for (const reverse of [false, true]) {
		const s = scope("ties");
		const original = [1, 2, 3, 4].map((n) => call(s, n, n));
		const copies = [
			{ ...original[0], ...legacy },
			{ ...original[1], session_attribution_state: "unattributed" },
			{ ...original[2], session_attribution_state: "resource_dot" },
			original[3]!,
		];
		for (const batch of reverse ? [copies, original] : [original, copies])
			await persist(batch);
		expect(await readSessionUsage(ch, s, signal)).toMatchObject({
			status: "available",
			observations: 1,
			eligible: 1,
			contributing: 1,
			input_tokens: { reported_sum: "4" },
		});
	}
});

test("complete legacy detail, usage and retained text precede attribution", async () => {
	const s = scope("rank");
	const old = (n: number, input: number) => ({
		...call(s, n, input),
		...legacy,
	});
	await persist([
		{ ...call(s, 1, 21), otlp: "a" },
		{ ...old(2, 22), metadata: "a" },
		call(s, 3, 3),
		old(4, 4),
		call(s, 5, 5),
		old(6, 6),
		{ ...old(7, 7), span_rank: "" },
	]);
	await persist([
		{ ...old(1, 1), otlp: "b" },
		{ ...call(s, 2, 2), metadata: "b" },
		old(3, 23),
		call(s, 4, 24),
		{ ...old(5, 5), retained_text_version: 1 },
		{ ...call(s, 6, 6), retained_text_version: 1 },
		call(s, 7, 27),
	]);
	expect(await readSessionUsage(ch, s, signal)).toMatchObject({
		observations: 4,
		input_tokens: { reported_sum: String(21 + 3 + 5 + 27), contributing: 4 },
	});
});

test("topology crosses the window and labels but never crosses Trace identities", async () => {
	const s = scope("topology");
	const child = (n: number, parent: number) => ({
		...call(s, n, 41),
		parent_observation_id: id(parent),
	});
	await persist([
		{ ...call(s, 1, 91, "other"), start_time: before },
		child(2, 1),
		call(s, 3, 31),
		{ ...child(4, 3), start_time: before },
		call(s, 5, 32),
		{ ...child(6, 5), ...legacy },
		call(s, 7, 33),
		{
			...child(8, 7),
			observation_id: "x".repeat(2048),
			usage_invocation: "excluded",
			session_attribution_state: "unattributed",
		},
		call(s, 9, 7),
		{ ...call(s, 1, 0), trace_id: trace(2) },
		{ ...child(2, 9), trace_id: trace(2) },
	]);
	expect(await readSessionUsage(ch, s, signal)).toMatchObject({
		status: "available",
		observations: 7,
		eligible: 7,
		excluded: 0,
		unknown: 0,
		ambiguous: 5,
		contributing: 2,
		input_tokens: { ambiguous: 5, contributing: 2, reported_sum: "7" },
		output_tokens: { ambiguous: 5, absent: 2, reported_sum: null },
	});
});

test("all four matching states can report zero; history never becomes session coverage", async () => {
	const s = scope("s.0");
	const empty = {
		status: "no_measurement",
		observations: 0,
		unknown: 0,
		contributing: 0,
		input_tokens: { reported_sum: null },
	};
	expect(await readSessionUsage(ch, s, signal)).toMatchObject(empty);
	await persist([
		{ ...call(s, 1, 41), ...legacy },
		{ ...call(s, 2, 42), session_attribution_state: "unattributed" },
	]);
	expect(await readSessionUsage(ch, s, signal)).toMatchObject(empty);
	await persist([
		{
			...call(s, 3, 0),
			session_attribution_state: "span_dot",
			discovery: ["session_id=s.0", "env=dev", "attr.session.id=s.0"],
		},
		call(s, 4, 0),
		{ ...call(s, 5, 0), session_attribution_state: "resource_dot" },
		{ ...call(s, 6, 0), session_attribution_state: "resource_underscore" },
	]);
	expect(
		await readSessionUsage(ch, { ...s, time_to: s.time_from }, signal),
	).toMatchObject({
		status: "available",
		observations: 4,
		contributing: 4,
		input_tokens: { reported_sum: "0" },
		total_tokens: { reported_sum: null },
	});
});

test("both candidate and entire history caps apply even to a single matching call", async () => {
	const s = scope("caps");
	await persist([
		call(s, 1, 7),
		{ ...call(s, 2, 10, "other"), start_time: before },
		{ ...call(s, 3, 10), ...legacy },
	]);
	const run = (candidates: number, observations: number) =>
		readSessionUsage(ch, s, signal, { candidates, observations });
	const over = {
		schema_version: 1,
		attribution_policy_version: 1,
		scope: "retained_session_window",
		source: "trace_derived",
		read_started_at: expect.any(String),
		status: "unavailable",
		reason: "budget_exceeded",
	} as const;
	const exact = { status: "available", observations: 1 };
	expect(await run(1, 3)).toMatchObject(exact);
	expect(await run(1, 2)).toEqual(over);
	expect(await run(1, 1)).toEqual(over);
	await persist([{ ...call(s, 1, 12), trace_id: trace(2), ...legacy }]);
	expect(await run(1, 20)).toEqual(over);
	expect(await run(2, 4)).toMatchObject(exact);
	const exec: typeof ch.exec = (request) =>
		ch.exec({
			...request,
			clickhouse_settings: {
				...request.clickhouse_settings,
				max_rows_to_read: "1",
			},
		});
	expect(await readSessionUsage({ exec }, s, signal)).toEqual(over);
});

test("retained all-zero Trace identity cannot contribute or hide unrelated valid reports", async () => {
	const s = scope("zero-trace");
	const zero = trace(0);
	await persist([
		call(s, 1, 7),
		{ ...call(s, 1, 40), trace_id: zero, ...legacy },
		{ ...call(s, 2, 90), trace_id: zero },
	]);
	const stored = await ch.query({
		query: `SELECT session_attribution_version, toString(usage_input_tokens) AS usage_input_tokens
			FROM observations WHERE organization_id = {org:String}
			AND project_id = {project:String} AND trace_id = {trace:String}
			ORDER BY observation_id`,
		query_params: {
			org: s.organization_id,
			project: s.project_id,
			trace: zero,
		},
		format: "JSONEachRow",
	});
	expect(await stored.json()).toEqual([
		{ session_attribution_version: 0, usage_input_tokens: "40" },
		{ session_attribution_version: 1, usage_input_tokens: "90" },
	]);
	expect(await readSessionUsage(ch, s, signal)).toMatchObject({
		status: "available",
		observations: 1,
		eligible: 1,
		unknown: 0,
		contributing: 1,
		input_tokens: { reported_sum: "7" },
	});
	for (const cap of [{ candidates: 1 }, { observations: 2 }]) {
		const result = await readSessionUsage(ch, s, signal, cap);
		expect(result).toMatchObject({
			status: "unavailable",
			reason: "budget_exceeded",
		});
		expect(result).not.toHaveProperty("observations");
		expect(result).not.toHaveProperty("input_tokens");
	}
});

test("the production topology ceiling admits exactly 10,000 and withholds the lookahead", async () => {
	const s = scope("ceiling");
	await persist([call(s, 1, 7)]);
	await ch.command({
		query: `INSERT INTO observations (organization_id, project_id, trace_id, observation_id, start_time)
			SELECT {org:String}, {project:String}, {trace:String}, leftPad(toString(number + 2),16,'0'),
			toDateTime64('2026-01-31 23:59:59',3) FROM numbers(9999)`,
		query_params: {
			org: s.organization_id,
			project: s.project_id,
			trace: trace(1),
		},
	});
	expect(await readSessionUsage(ch, s, signal)).toMatchObject({
		status: "available",
		observations: 1,
		input_tokens: { reported_sum: "7" },
	});
	await persist([call(s, 0xffff, 99, "another")]);
	const over = await readSessionUsage(ch, s, signal);
	expect(over).toMatchObject({
		status: "unavailable",
		reason: "budget_exceeded",
	});
	expect(over).not.toHaveProperty("observations");
	expect(over).not.toHaveProperty("input_tokens");
}, 30_000);
