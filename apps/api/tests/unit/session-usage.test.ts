import { expect, mock, test } from "bun:test";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { Readable } from "node:stream";
import {
	type ClickHouseClient,
	ClickHouseLogLevel,
	createClient,
} from "@clickhouse/client";
import { logicalObservations } from "../../src/db/logical-traces.js";
import { tokenFields } from "../../src/db/observation-evidence-read.js";
import { readSessionUsage } from "../../src/db/session-usage.js";

const scope = {
	organization_id: "private-org",
	project_id: "private-project",
	session_id: "private-label+A",
	time_from: "2026-02-01T00:00:00Z",
	time_to: "2026-02-08T00:00:00Z",
};
const signal = new AbortController().signal;
const origin = {
	source: "trace_derived",
	scope: "retained_session_window",
	schema_version: 1,
	attribution_policy_version: 1,
	read_started_at: expect.any(String),
} as const;
function unavailable(
	reason: "budget_exceeded" | "deadline_exceeded" | "resource_exhausted",
) {
	return { ...origin, status: "unavailable", reason } as const;
}
const id = (n: number) => n.toString(16).padStart(16, "0");
const missing = (state: "unknown" | "absent") =>
	Object.fromEntries(
		tokenFields.flatMap((field) => [
			[`usage_${field}_state`, state],
			[`usage_${field}`, null],
		]),
	);
const call = (n: number, matched = 1) => ({
	trace_key: "a".repeat(32),
	id: id(n),
	parent: null,
	matched,
	usage_version: 1,
	usage_invocation: "confirmed",
	...missing("absent"),
	usage_input_tokens_state: "llm.token_count.prompt",
	usage_input_tokens: "7",
});
const json = (data: unknown[], extra = {}) =>
	JSON.stringify({
		data,
		rows: data.length,
		rows_before_limit_at_least: data.length,
		...extra,
	});
type Request = Parameters<ClickHouseClient["exec"]>[0];
function fixture(body: string | Readable, extra = {}) {
	const stream =
		typeof body === "string" ? Readable.from([Buffer.from(body)]) : body;
	const exec = mock(async (_request: Request) => ({
		stream,
		query_id: "private-query",
		response_headers: {},
		http_status_code: 200,
		...extra,
	}));
	return { exec, stream };
}

test("one scoped statement binds selectors outside SQL and URLs and retains all production guards", async () => {
	const client = fixture(json([]));
	const usage = await readSessionUsage(client, scope, signal);
	expect(usage.status).toBe("no_measurement");
	expect(new Date(usage.read_started_at).toISOString()).toBe(
		usage.read_started_at,
	);
	expect(client.exec).toHaveBeenCalledTimes(1);
	const [request] = client.exec.mock.calls[0]!;
	expect(request.query).toBe("");
	expect(request.query_params).toBeUndefined();
	expect(request.ignore_error_response).toBe(true);
	expect(request.clickhouse_settings).toMatchObject({
		session_timezone: "UTC",
		max_rows_to_read: "500000",
		max_bytes_to_read: "268435456",
		max_rows_in_set: "10000",
		max_bytes_in_set: "16777216",
		max_rows_to_group_by: "10001",
		max_memory_usage: "268435456",
		max_result_bytes: "16777216",
		max_result_rows: "10001",
		max_execution_time: 10,
		read_overflow_mode: "throw",
		set_overflow_mode: "throw",
		group_by_overflow_mode: "throw",
		result_overflow_mode: "throw",
		timeout_overflow_mode: "throw",
		wait_end_of_query: 1,
		exact_rows_before_limit: 1,
		output_format_json_quote_64bit_integers: 1,
	});
	if (!("values" in request)) throw new Error("Missing bindings");
	let body = "";
	for await (const chunk of request.values) body += chunk;
	const form = await new Response(body, {
		headers: request.http_headers,
	}).formData();
	expect(form.get("param_organization_id")).toBe(scope.organization_id);
	expect(form.get("param_project_id")).toBe(scope.project_id);
	expect(form.get("param_label0")).toBe(`session_id=${scope.session_id}`);
	expect(form.get("param_time_from")).toBe("2026-02-01 00:00:00");
	expect(form.get("param_time_to")).toBe("2026-02-08 00:00:00");
	expect(form.get("param_limit")).toBe("10001");
	expect(form.get("param_candidate_limit")).toBe("10001");
	const sql = String(form.get("query"));
	expect(sql).not.toContain("private");
	expect(
		sql.match(
			/FROM observations WHERE organization_id = \{organization_id: String\} AND project_id = \{project_id: String\}/g,
		),
	).toHaveLength(2);
	expect(sql.match(/argMin\(/g)).toHaveLength(1);
	const key = /tuple\(empty\(span_rank\).*?\)\) AS chosen/
		.exec(logicalObservations("", "rest-detail"))![0]
		.replace(") AS chosen", "");
	expect(sql.split(key)).toHaveLength(3);
	expect(sql.replaceAll(key, "")).not.toMatch(
		/input_text|output_text|metadata|otlp|retained_text|model|name|scores_summary|\*/,
	);
	expect(sql).toContain("LIMIT {limit: UInt32} FORMAT JSON");
});

test("scope, exact labels, finite UTC windows and downward-only budgets are checked before dispatch", async () => {
	const client = fixture(json([]));
	for (const override of [
		{ organization_id: " " },
		{ project_id: "" },
		{ session_id: "" },
		{ session_id: "private=label" },
		{ session_id: "s".repeat(129) },
		{ time_from: "" },
		{ time_from: "2026-02-30T00:00:00Z" },
		{ time_to: "2026-02-08T00:00:00" },
		{ time_to: "2026-02-08T00:00:00.001Z" },
		{ time_to: "2026-01-31T23:59:59.999Z" },
	]) {
		await expect(
			readSessionUsage(client, { ...scope, ...override }, signal),
		).rejects.toThrow();
	}
	for (const key of ["observations", "candidates", "deadlineMs"]) {
		for (const value of [0, 0.5, Number.NaN, 10_001]) {
			await expect(
				readSessionUsage(client, scope, signal, { [key]: value }),
			).rejects.toThrow("limit");
		}
	}
	await expect(
		readSessionUsage(client, scope, AbortSignal.abort(new Error("cancel"))),
	).rejects.toThrow("cancel");
	expect(client.exec).not.toHaveBeenCalled();
});

test("counts only matching observations and partitions each field before summing across Traces", async () => {
	const data = [
		{
			...call(1),
			usage_output_tokens: "0",
			usage_output_tokens_state: "llm.token_count.completion",
		},
		...(["absent", "invalid", "duplicate", "conflict"] as const).map(
			(state, i) => ({
				...call(i + 2),
				usage_input_tokens: null,
				usage_input_tokens_state: state,
			}),
		),
		{ ...call(6), usage_invocation: "unproven" },
		{ ...call(7), usage_invocation: "excluded" },
		{
			...call(8),
			usage_version: 0,
			usage_invocation: "unknown",
			...missing("unknown"),
		},
		{ ...call(9), parent: id(8) },
		{ ...call(10), parent: id(11) },
		{ ...call(11, 0), parent: id(10) },
		{
			...call(12, 0),
			usage_total_tokens: "90",
			usage_total_tokens_state: "llm.token_count.total",
		},
		{
			...call(1),
			trace_key: "b".repeat(32),
			usage_input_tokens: "9007199254740991",
		},
	];
	const result = await readSessionUsage(fixture(json(data)), scope, signal);
	const absent = {
		eligible: 8,
		ambiguous: 2,
		contributing: 0,
		absent: 6,
		invalid: 0,
		duplicate: 0,
		conflict: 0,
		reported_sum: null,
	};
	expect(result).toEqual({
		...origin,
		status: "available",
		observations: 11,
		eligible: 8,
		ambiguous: 2,
		unknown: 1,
		excluded: 1,
		unproven: 1,
		contributing: 2,
		input_tokens: {
			...absent,
			reported_sum: String(7n + BigInt(Number.MAX_SAFE_INTEGER)),
			contributing: 2,
			absent: 1,
			invalid: 1,
			conflict: 1,
			duplicate: 1,
		},
		output_tokens: { ...absent, contributing: 1, absent: 5, reported_sum: "0" },
		cache_read_input_tokens: absent,
		cache_write_input_tokens: absent,
		reasoning_tokens: absent,
		total_tokens: absent,
	});
});

test("no measurement retains matching-only coverage after a nonlinkable veto", async () => {
	const data = [
		call(1),
		{ ...call(0, 0), parent: id(1), usage_invocation: "excluded" },
		{ ...call(2), parent: id(0) },
		{ ...call(3), ...missing("absent") },
		call(4, 0),
	];
	expect(
		await readSessionUsage(fixture(json(data)), scope, signal),
	).toMatchObject({
		status: "no_measurement",
		observations: 3,
		eligible: 3,
		ambiguous: 2,
		contributing: 0,
		input_tokens: { reported_sum: null, absent: 1 },
	});
});

test("rejects truncated documents, exceptions, row loss, invalid identities and unquoted counts", async () => {
	for (const text of [
		"not JSON: private",
		json([]).slice(0, -1),
		`${json([])}private`,
		json([], { exception: "private" }),
		json([], { rows: "0" }),
		json([], { rows_before_limit_at_least: undefined }),
		json([], { rows_before_limit_at_least: 1 }),
		json([call(1)], { rows: 0 }),
		json([call(1), call(1, 0)]),
		...[
			{ trace_key: "" },
			{ trace_key: "0".repeat(32) },
			{ parent: "private" },
			{ id: id(1).repeat(2) },
			{ matched: 2 },
			{ usage_input_tokens: 7 },
			{ usage_input_tokens: "7e0" },
			{ usage_invocation: "private" },
			{ usage_version: 0 },
			{ usage_total_tokens: undefined },
		].map((change) => json([{ ...call(1), ...change }])),
	]) {
		await expect(
			readSessionUsage(fixture(text), scope, signal),
		).rejects.toThrow("Session usage read failed");
	}
});

test("caps raw bytes even for non-JSON errors and never accepts a valid prefix", async () => {
	for (const http_status_code of [200, 500]) {
		const stream = new Readable({ read() {} });
		stream.push(Buffer.from(json([])));
		stream.push(Buffer.alloc(16 * 1024 * 1024, 32));
		const client = fixture(stream, { http_status_code });
		expect(await readSessionUsage(client, scope, signal)).toEqual(
			unavailable("budget_exceeded"),
		);
		expect(stream.destroyed).toBe(true);
		expect(stream.listenerCount("data")).toBe(0);
	}
});

test("only recognized resource failures return unavailable without diagnostics or partial results", async () => {
	for (const [type, reason] of [
		["SET_SIZE_LIMIT_EXCEEDED", "budget_exceeded"],
		["TOO_MANY_ROWS_OR_BYTES", "budget_exceeded"],
		["TOO_MANY_BYTES", "budget_exceeded"],
		["MEMORY_LIMIT_EXCEEDED", "resource_exhausted"],
		["QUOTA_EXCEEDED", "resource_exhausted"],
		["TIMEOUT_EXCEEDED", "deadline_exceeded"],
	] as const) {
		const client = fixture("");
		client.exec.mockRejectedValueOnce(
			Object.assign(new Error("private"), { type }),
		);
		expect(await readSessionUsage(client, scope, signal)).toEqual(
			unavailable(reason),
		);
	}
	for (const error of [
		new Error("private TIMEOUT_EXCEEDED"),
		Object.assign(new Error("Timeout error."), { code: "62" }),
	]) {
		const client = fixture("");
		client.exec.mockRejectedValueOnce(error);
		await expect(readSessionUsage(client, scope, signal)).rejects.toThrow(
			"Session usage read failed",
		);
	}
	for (const extra of [
		{ http_status_code: 500 },
		{ summary: { result_rows: "1" } },
		{ response_headers: { "x-clickhouse-exception-code": "62" } },
	]) {
		await expect(
			readSessionUsage(fixture(json([]), extra), scope, signal),
		).rejects.toThrow("Session usage read failed");
	}
});

test("caller abort after headers destroys once and awaits body settlement", async () => {
	const caller = new AbortController();
	let settled = false;
	const destroy = mock(
		(error: Error | null, done: (error: Error | null) => void) => {
			setTimeout(() => {
				settled = true;
				done(error);
			}, 5);
		},
	);
	const stream = new Readable({
		read() {
			caller.abort(new Error("caller canceled"));
		},
		destroy,
	});
	const client = fixture(stream);
	await expect(readSessionUsage(client, scope, caller.signal)).rejects.toThrow(
		"caller canceled",
	);
	expect(settled).toBe(true);
	expect(destroy).toHaveBeenCalledTimes(1);
	expect(stream.listenerCount("data")).toBe(0);
});

for (const stage of ["headers", "body", "oversize"]) {
	test(`the pinned client closes a stalled ${stage} socket without selectors in the URL`, async () => {
		let socket: Socket | undefined;
		let requestLine = "";
		let disconnected!: () => void;
		const closed = new Promise<void>((resolve) => {
			disconnected = resolve;
		});
		const server = createServer((peer) => {
			socket = peer;
			peer.once("close", disconnected);
			peer.once("data", (chunk) => {
				requestLine = chunk.toString().split("\r\n")[0]!;
				if (stage === "body")
					peer.write("HTTP/1.1 200 OK\r\nContent-Length: 5000\r\n\r\n{");
				if (stage === "oversize") {
					const bytes = 16 * 1024 * 1024 + 1;
					peer.write(`HTTP/1.1 200 OK\r\nContent-Length: ${bytes + 1}\r\n\r\n`);
					peer.write(Buffer.alloc(bytes, 32));
				}
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const client = createClient({
			url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			log: { level: ClickHouseLogLevel.OFF },
		});
		let received = false;
		const exec: typeof client.exec = async (req) => {
			const response = await client.exec(req);
			received = true;
			return response;
		};
		try {
			const large = stage === "oversize";
			const deadlineMs = large ? 3000 : 200;
			const result = await readSessionUsage({ exec }, scope, signal, {
				deadlineMs,
			});
			expect(received).toBe(stage !== "headers");
			expect(result).toEqual(
				unavailable(large ? "budget_exceeded" : "deadline_exceeded"),
			);
			await closed;
			expect(requestLine).toStartWith("POST ");
			expect(requestLine).not.toContain("private");
			expect(requestLine).not.toContain("param_");
		} finally {
			socket?.destroy();
			await client.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
}
