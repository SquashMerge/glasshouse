import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createClient } from "@clickhouse/client";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createApiApp } from "../../src/index.js";
import { clickhouseUrl } from "../../src/db/clickhouse.js";
import {
	MAX_RETAINED_TEXT_BYTES,
	MAX_RETAINED_METADATA_BYTES,
	MAX_TRACE_RESPONSE_BYTES,
} from "../../src/db/trace-payload-bounds.js";
import { sseMaxPendingBytes } from "../../src/lib/authorized-sse.js";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization.js";

const encoder = new TextEncoder();
const marker = `trace-bounds-${randomBytes(8).toString("hex")}`;
const traceIds = [
	randomBytes(16).toString("hex"),
	randomBytes(16).toString("hex"),
	randomBytes(16).toString("hex"),
	randomBytes(16).toString("hex"),
];
const organizationId = randomUUID();
const projectId = randomUUID();
const credential = {
	username: `trace-bounds-${randomBytes(8).toString("hex")}`,
	password: randomBytes(24).toString("base64url"),
	organization_id: organizationId,
};
const client = createClient({
	url: clickhouseUrl(),
	database: process.env.CLICKHOUSE_DB ?? "glasshouse",
	username: process.env.CLICKHOUSE_USER ?? "glasshouse",
	password: process.env.CLICKHOUSE_PASSWORD ?? "",
});
const pg = new Pool({ connectionString: process.env.DATABASE_URL });

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let authorization: string;

function bytes(value: unknown): number {
	return encoder.encode(JSON.stringify(value)).byteLength;
}

const exactInput = "a".repeat(MAX_RETAINED_TEXT_BYTES);
const exactOutput = `${"界".repeat(2_730)}aa`;
const metadataFirstValue = "a".repeat(MAX_RETAINED_TEXT_BYTES);
const metadataSecondValue = "a".repeat(
	MAX_RETAINED_METADATA_BYTES -
		bytes({
			schema_version: 1,
			attributes: [
				{ key: "metadata.first", value: { stringValue: metadataFirstValue } },
				{ key: "metadata.second", value: { stringValue: "" } },
			],
		}),
);

function span(traceId: string, index: number, exact = false) {
	return {
		trace_id: traceId,
		span_id: (index + 1).toString(16).padStart(16, "0"),
		name: marker,
		start_time_unix_nano: String(1_700_000_000_000_000_000 + index * 1_000_000),
		end_time_unix_nano: String(1_700_000_000_100_000_000 + index * 1_000_000),
		attributes: [
			{ key: "gen_ai.system", value: { stringValue: "openai" } },
			{
				key: "gen_ai.prompt.0.content",
				value: {
					stringValue: exact
						? exactInput
						: "a".repeat(MAX_RETAINED_TEXT_BYTES + 1),
				},
			},
			{
				key: "gen_ai.completion.0.content",
				value: {
					stringValue: exact ? exactOutput : "界".repeat(2_731),
				},
			},
		],
	};
}

function metadataSpan(traceId: string, index: number, overLimit: boolean) {
	return {
		trace_id: traceId,
		span_id: (index + 1).toString(16).padStart(16, "0"),
		name: marker,
		start_time_unix_nano: String(1_700_000_000_000_000_000 + index * 1_000_000),
		end_time_unix_nano: String(1_700_000_000_100_000_000 + index * 1_000_000),
		attributes: [
			{ key: "metadata.first", value: { stringValue: metadataFirstValue } },
			{
				key: "metadata.second",
				value: { stringValue: `${metadataSecondValue}${overLimit ? "a" : ""}` },
			},
		],
	};
}

async function request(path: string, init: RequestInit = {}) {
	return fetch(`${baseUrl}${path}`, {
		...init,
		headers: {
			authorization,
			...init.headers,
		},
	});
}

async function readSseUntil(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	event: string,
): Promise<Record<string, unknown>> {
	let buffered = "";
	for (;;) {
		const result = await reader.read();
		expect(result.done).toBe(false);
		buffered += new TextDecoder().decode(result.value, { stream: true });
		let boundary: number;
		while ((boundary = buffered.indexOf("\n\n")) >= 0) {
			const frame = buffered.slice(0, boundary);
			buffered = buffered.slice(boundary + 2);
			if (!frame.startsWith(`event: ${event}\n`)) continue;
			expect(frame).not.toMatch(
				/sessionAttribution|session_attribution|span_dot/,
			);
			const data = frame
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => line.slice("data: ".length))
				.join("\n");
			return JSON.parse(data) as Record<string, unknown>;
		}
	}
}

afterAll(async () => {
	server?.stop(true);
	await client.close();
	await pg.end();
});

describe("real OTLP retained trace bounds", () => {
	beforeAll(async () => {
		await pg.query(
			`WITH organization AS (
				INSERT INTO organizations (id, name, slug, default_project_id)
				VALUES ($1, $2, $3, $4)
				RETURNING id
			)
			INSERT INTO projects (id, organization_id, name, slug)
			SELECT $4, id, 'Default Project', 'default'
			FROM organization`,
			[organizationId, marker, marker, projectId],
		);
		const bootstrapEnv = {
			...process.env,
			GLASSHOUSE_BASIC_AUTH_CREDENTIALS: JSON.stringify([credential]),
			GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: credential.username,
		};
		await bootstrapAuthorization(bootstrapEnv);
		authorization = `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`;
		const configuredCredentials = process.env.GLASSHOUSE_BASIC_AUTH_CREDENTIALS;
		process.env.GLASSHOUSE_BASIC_AUTH_CREDENTIALS = JSON.stringify([
			credential,
		]);
		try {
			server = Bun.serve({ port: 0, fetch: createApiApp().fetch });
		} finally {
			if (configuredCredentials === undefined)
				delete process.env.GLASSHOUSE_BASIC_AUTH_CREDENTIALS;
			else
				process.env.GLASSHOUSE_BASIC_AUTH_CREDENTIALS = configuredCredentials;
		}
		baseUrl = server.url.toString().replace(/\/$/, "");
	});

	it("keeps existing JSON identical across REST detail, lists and detail SSE", async () => {
		const traceId = "a1".repeat(16);
		const path = `/v1/traces/${traceId}`;
		const scoped = `?project_id=${projectId}`;
		const observation = {
			...span(traceId, 0),
			name: "evidence-compatibility",
			attributes: [
				{ key: "session.id", value: { stringValue: "Case+A" } },
				{ key: "input.value", value: { stringValue: "界" } },
				{ key: "gen_ai.usage.input_tokens", value: { intValue: "8" } },
			],
		};
		const post = async (spanId: string) => {
			const spans = [{ ...observation, span_id: spanId }];
			const response = await request("/v1/traces", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-glasshouse-project-id": projectId,
				},
				body: JSON.stringify({
					resource_spans: [{ scope_spans: [{ spans }] }],
				}),
			});
			expect(response.status).toBe(200);
		};
		await post(observation.span_id);
		const readPublic = async (url: string) => {
			const response = await request(url);
			expect(response.status).toBe(200);
			const raw = await response.text();
			expect(raw).toContain("Case+A");
			expect(raw).not.toMatch(
				/sessionAttribution|session_attribution|span_dot/,
			);
			return JSON.parse(raw);
		};
		const detail = await readPublic(path + scoped);
		expect(detail.trace_usage).toMatchObject({
			observations: 1,
			unproven: 1,
			eligible: 0,
			input_tokens: { reported_sum: null },
		});
		expect(detail.observations).toHaveLength(1);
		const { usage, retained_text, ...legacy } = detail.observations[0];
		expect(usage.input_tokens.count).toBe(8);
		expect(retained_text.input.retained_bytes).toBe(3);
		const original = { trace: detail.trace, observations: [legacy] };
		const traces = await readPublic(
			`/v1/traces${scoped}&filter[name]=${observation.name}`,
		);
		const observations = await readPublic(
			`/v1/observations${scoped}&filter[trace_id]=${traceId}`,
		);
		expect(traces).toEqual({ items: [detail.trace], total: 1 });
		const { otlp, ...listed } = legacy;
		expect(otlp.schema_version).toBe(1);
		expect(observations).toEqual({ items: [listed], total: 1 });
		const events = await request(`${path}/events${scoped}`);
		expect(events.status).toBe(200);
		const reader = events.body!.getReader();
		try {
			const snapshot = await readSseUntil(reader, "snapshot");
			expect(JSON.stringify(snapshot)).toBe(JSON.stringify(original));
			await post("2".repeat(16));
			const live = await readSseUntil(reader, "observation");
			expect(live.observation).toMatchObject({
				observation_id: "2".repeat(16),
			});
			const stored = await client.query({
				query: `SELECT session_attribution_version, session_attribution_state
					FROM observations WHERE organization_id = {organizationId:String}
					AND project_id = {projectId:String} AND trace_id = {traceId:String}`,
				query_params: { organizationId, projectId, traceId },
				format: "JSONEachRow",
			});
			const evidence = {
				session_attribution_version: 1,
				session_attribution_state: "span_dot",
			};
			expect(await stored.json()).toEqual([evidence, evidence]);
			expect(JSON.stringify(live)).toContain("Case+A");
			for (const payload of [original, traces, observations, snapshot, live]) {
				expect(JSON.stringify(payload)).not.toMatch(
					/"(?:trace_usage|usage|usage_\w+|retainedText|retained_text\w*|\w+_(?:pre_clip_bytes|retained_bytes|retention_clipped))":/,
				);
			}
		} finally {
			await reader.cancel();
		}
	});

	it("persists first-bound UTF-8 evidence after the Observation writer re-bounds text", async () => {
		const traceId = randomBytes(16).toString("hex");
		const observation = {
			...span(traceId, 0),
			name: "retention-boundary",
			attributes: [
				{
					key: "gen_ai.prompt.0.content",
					value: { stringValue: `${"a".repeat(8191)}😀` },
				},
				{
					key: "output.value",
					value: { stringValue: `${"b".repeat(8188)}😀` },
				},
			],
		};
		const ingest = await request("/v1/traces", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-glasshouse-project-id": projectId,
			},
			body: JSON.stringify({
				resource_spans: [{ scope_spans: [{ spans: [observation] }] }],
			}),
		});
		expect(ingest.status).toBe(200);
		const result = await client.query({
			query: `SELECT COLUMNS('^((input|output)_(pre_clip_bytes|retained_bytes|retention_clipped|retained_truncated)|retained_text_version)$'),
				toUInt8(isValidUTF8(input_text) AND input_text = repeat('a', 8191)) AS input_ok,
				toUInt8(isValidUTF8(output_text) AND output_text = concat(repeat('b', 8188), '😀')) AS output_ok
				FROM observations WHERE organization_id = {organization:String} AND project_id = {project:String}
				AND trace_id = {trace:String} AND observation_id = {observation:String}`,
			query_params: {
				organization: organizationId,
				project: projectId,
				trace: traceId,
				observation: observation.span_id,
			},
			format: "JSONEachRow",
		});
		const rows = await result.json<Record<string, unknown>>();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			input_ok: 1,
			output_ok: 1,
			input_retained_truncated: true,
			output_retained_truncated: false,
		});
		expect(rows[0]).toMatchObject({
			retained_text_version: 1,
			input_pre_clip_bytes: 8195,
			input_retained_bytes: 8191,
			input_retention_clipped: true,
			output_pre_clip_bytes: 8192,
			output_retained_bytes: 8192,
			output_retention_clipped: false,
		});
	});

	describe("fallback text evidence", () => {
		const prompt = "gen_ai.prompt.0.content";
		const completion = "gen_ai.completion.0.content";
		async function stored(
			preferred: { key: string; value?: unknown }[],
			input: string,
			output: string,
		) {
			const traceId = randomBytes(16).toString("hex");
			const observation = {
				...span(traceId, 0),
				name: "retention-fallback",
				attributes: [
					...preferred,
					{ key: "input.value", value: { stringValue: input } },
					{ key: "output.value", value: { stringValue: output } },
				],
			};
			const ingest = await request("/v1/traces", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-glasshouse-project-id": projectId,
				},
				body: JSON.stringify({
					resource_spans: [{ scope_spans: [{ spans: [observation] }] }],
				}),
			});
			expect(ingest.status).toBe(200);
			const result = await client.query({
				query: `SELECT retained_text_version, input_pre_clip_bytes, input_retained_bytes, input_retention_clipped,
					output_pre_clip_bytes, output_retained_bytes, output_retention_clipped,
					input_retained_truncated, output_retained_truncated,
					toUInt8(input_text = {input:String}) AS input_ok,
					toUInt8(output_text = {output:String}) AS output_ok
					FROM observations WHERE organization_id = {organization:String} AND project_id = {project:String}
					AND trace_id = {trace:String} AND observation_id = {observation:String}`,
				query_params: {
					organization: organizationId,
					project: projectId,
					trace: traceId,
					observation: observation.span_id,
					input,
					output,
				},
				format: "JSONEachRow",
			});
			const rows = await result.json<Record<string, unknown>>();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				input_ok: 1,
				output_ok: 1,
				input_retained_truncated: false,
				output_retained_truncated: false,
				retained_text_version: 1,
			});
			return rows[0];
		}

		it("measures empty input and multibyte output after null and absent values", async () => {
			const row = await stored(
				[{ key: prompt, value: null }, { key: completion }],
				"",
				"界",
			);
			expect(row).toMatchObject({
				input_pre_clip_bytes: 0,
				input_retained_bytes: 0,
				input_retention_clipped: false,
				output_pre_clip_bytes: 3,
				output_retained_bytes: 3,
				output_retention_clipped: false,
			});
		});

		it("measures multibyte input and empty output after unset or non-string values", async () => {
			for (const [input, output] of [
				[undefined, null],
				[{}, { stringValue: null }],
				[{ boolValue: false }, { intValue: "0" }],
				[{ doubleValue: 0 }, { bytesValue: "" }],
				[{ arrayValue: { values: [] } }, { kvlistValue: {} }],
			]) {
				const row = await stored(
					[
						{ key: prompt, value: input },
						{ key: completion, value: output },
					],
					"😀",
					"",
				);
				expect(row).toMatchObject({
					input_pre_clip_bytes: 4,
					input_retained_bytes: 4,
					input_retention_clipped: false,
					output_pre_clip_bytes: 0,
					output_retained_bytes: 0,
					output_retention_clipped: false,
				});
			}
		});

		it("withholds facts when duplicate or malformed preferred strings match the fallback", async () => {
			const row = await stored(
				[
					{ key: prompt, value: { stringValue: "界" } },
					{ key: prompt, value: { stringValue: "界" } },
					{ key: completion, value: { stringValue: "", extension: true } },
				],
				"界",
				"",
			);
			expect(row).toMatchObject({
				input_pre_clip_bytes: null,
				input_retained_bytes: null,
				input_retention_clipped: null,
				output_pre_clip_bytes: null,
				output_retained_bytes: null,
				output_retention_clipped: null,
			});
		});
	});

	it("distinguishes empty and missing fields without measuring removed aliases or replacements", async () => {
		const text = (key: string, stringValue: string) => ({
			key,
			value: { stringValue },
		});
		async function stored(attributes: ReturnType<typeof text>[]) {
			const traceId = randomBytes(16).toString("hex");
			const observation = {
				...span(traceId, 0),
				name: "retention-provenance",
				attributes,
			};
			const ingest = await request("/v1/traces", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-glasshouse-project-id": projectId,
				},
				body: JSON.stringify({
					resource_spans: [{ scope_spans: [{ spans: [observation] }] }],
				}),
			});
			expect(ingest.status).toBe(200);
			const result = await client.query({
				query: `SELECT retained_text_version, input_pre_clip_bytes, input_retained_bytes, input_retention_clipped,
					output_pre_clip_bytes, output_retained_bytes, output_retention_clipped,
					input_retained_truncated, output_retained_truncated,
					toUInt8(input_text = '界') AS fallback_ok,
					toUInt8(input_text = '[REDACTED]' AND output_text = '[REDACTED]') AS replaced
					FROM observations WHERE organization_id = {organization:String} AND project_id = {project:String}
					AND trace_id = {trace:String} AND observation_id = {observation:String}`,
				query_params: {
					organization: organizationId,
					project: projectId,
					trace: traceId,
					observation: observation.span_id,
				},
				format: "JSONEachRow",
			});
			const rows = await result.json<Record<string, unknown>>();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				retained_text_version: 1,
				input_retained_truncated: false,
				output_retained_truncated: false,
			});
			return rows[0];
		}
		const unknownInput = {
			input_pre_clip_bytes: null,
			input_retained_bytes: null,
			input_retention_clipped: null,
		};
		const unknownOutput = {
			output_pre_clip_bytes: null,
			output_retained_bytes: null,
			output_retention_clipped: null,
		};
		expect(await stored([text("input.value", "")])).toMatchObject({
			input_pre_clip_bytes: 0,
			input_retained_bytes: 0,
			input_retention_clipped: false,
			...unknownOutput,
		});
		const removed = text("gen_ai.prompt.0.content", "x".repeat(9000));
		const uninspectable = { ...removed, extension: true };
		expect(
			await stored([
				uninspectable,
				text("input.value", "界"),
				text("output.value", "first"),
				text("output.value", "second"),
			]),
		).toMatchObject({ ...unknownInput, ...unknownOutput, fallback_ok: 1 });
		const previousKeys = process.env.GLASSHOUSE_REDACT_KEYS;
		const previousInput = process.env.GLASSHOUSE_REDACT_INPUT;
		try {
			process.env.GLASSHOUSE_REDACT_KEYS = removed.key;
			expect(
				await stored([
					removed,
					text("input.value", "界"),
					text("output.value", "[REDACTED]"),
				]),
			).toMatchObject({
				...unknownInput,
				fallback_ok: 1,
				output_pre_clip_bytes: 10,
				output_retained_bytes: 10,
				output_retention_clipped: false,
			});
			process.env.GLASSHOUSE_REDACT_INPUT = "true";
			expect(
				await stored([
					text("input.value", "界".repeat(3000)),
					text("gen_ai.completion.0.content", "x".repeat(9000)),
				]),
			).toMatchObject({ ...unknownInput, ...unknownOutput, replaced: 1 });
		} finally {
			if (previousKeys === undefined) delete process.env.GLASSHOUSE_REDACT_KEYS;
			else process.env.GLASSHOUSE_REDACT_KEYS = previousKeys;
			if (previousInput === undefined)
				delete process.env.GLASSHOUSE_REDACT_INPUT;
			else process.env.GLASSHOUSE_REDACT_INPUT = previousInput;
		}
	});

	it("persists bounded UTF-8 fields and exposes every REST and SSE continuation page", async () => {
		const spans = [
			...Array.from({ length: 15 }, (_, index) => span(traceIds[0]!, index)),
			span(traceIds[1]!, 100, true),
			metadataSpan(traceIds[2]!, 200, false),
			metadataSpan(traceIds[3]!, 300, true),
		];
		const ingest = await request("/v1/traces", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-glasshouse-project-id": projectId,
			},
			body: JSON.stringify({
				resource_spans: [
					{
						resource: { attributes: [] },
						scope_spans: [{ scope: { name: marker }, spans }],
					},
				],
			}),
		});
		expect(ingest.status).toBe(200);

		const stored = await client.query({
			query:
				"SELECT input_text, output_text, input_retained_truncated, output_retained_truncated FROM observations WHERE trace_id = {trace_id: String} AND project_id = {project_id: String} ORDER BY observation_id",
			query_params: { trace_id: traceIds[0]!, project_id: projectId },
			format: "JSONEachRow",
		});
		const storedRows = (await stored.json()) as Array<{
			input_text: string;
			output_text: string;
			input_retained_truncated: boolean;
			output_retained_truncated: boolean;
		}>;
		expect(storedRows).toHaveLength(15);
		for (const row of storedRows) {
			expect(encoder.encode(row.input_text).byteLength).toBe(
				MAX_RETAINED_TEXT_BYTES,
			);
			expect(encoder.encode(row.output_text).byteLength).toBeLessThanOrEqual(
				MAX_RETAINED_TEXT_BYTES,
			);
			expect(row.input_retained_truncated).toBe(true);
			expect(row.output_retained_truncated).toBe(true);
		}

		const storedTraces = await client.query({
			query:
				"SELECT trace_id, input_text, output_text, input_retained_truncated, output_retained_truncated FROM traces WHERE trace_id IN ({over_limit: String}, {exact: String}) AND project_id = {project_id: String}",
			query_params: {
				over_limit: traceIds[0]!,
				exact: traceIds[1]!,
				project_id: projectId,
			},
			format: "JSONEachRow",
		});
		const traceRows = (await storedTraces.json()) as Array<{
			trace_id: string;
			input_text: string;
			output_text: string;
			input_retained_truncated: boolean;
			output_retained_truncated: boolean;
		}>;
		expect(
			traceRows.filter((row) => row.trace_id === traceIds[0]),
		).toHaveLength(1);
		for (const row of traceRows) {
			const exact = row.trace_id === traceIds[1];
			expect(encoder.encode(row.input_text).byteLength).toBe(
				MAX_RETAINED_TEXT_BYTES,
			);
			expect(encoder.encode(row.output_text).byteLength).toBe(
				exact ? MAX_RETAINED_TEXT_BYTES : MAX_RETAINED_TEXT_BYTES - 2,
			);
			expect(row.input_retained_truncated).toBe(!exact);
			expect(row.output_retained_truncated).toBe(!exact);
		}

		const storedMetadata = await client.query({
			query:
				"SELECT trace_id, metadata FROM observations WHERE trace_id IN ({exact: String}, {over_limit: String}) AND project_id = {project_id: String}",
			query_params: {
				exact: traceIds[2]!,
				over_limit: traceIds[3]!,
				project_id: projectId,
			},
			format: "JSONEachRow",
		});
		const metadataRows = (await storedMetadata.json()) as Array<{
			trace_id: string;
			metadata: string;
		}>;
		expect(metadataRows).toHaveLength(2);
		for (const row of metadataRows) {
			const metadata = JSON.parse(row.metadata) as {
				attributes: unknown[];
				truncated?: boolean;
			};
			const overLimit = row.trace_id === traceIds[3];
			expect(metadata.attributes).toHaveLength(overLimit ? 1 : 2);
			if (!overLimit) {
				expect(encoder.encode(row.metadata).byteLength).toBe(
					MAX_RETAINED_METADATA_BYTES,
				);
			}
			expect(encoder.encode(row.metadata).byteLength).toBeLessThanOrEqual(
				MAX_RETAINED_METADATA_BYTES,
			);
			expect(metadata.truncated === true).toBe(overLimit);
		}

		let traceCursor: string | undefined;
		const listedTraceIds: string[] = [];
		do {
			const response = await request(
				`/v1/traces?project_id=${projectId}&filter[name]=${marker}&limit=1${traceCursor ? `&cursor=${traceCursor}` : ""}`,
			);
			expect(response.status).toBe(200);
			const raw = await response.text();
			const page = JSON.parse(raw) as {
				items: Array<{
					trace_id: string;
					input_text: string;
					output_text: string;
					input_retained_truncated?: boolean;
					output_retained_truncated?: boolean;
					input_excerpt_truncated?: boolean;
				}>;
				next_cursor?: string;
			};
			expect(encoder.encode(raw).byteLength).toBeLessThanOrEqual(
				MAX_TRACE_RESPONSE_BYTES,
			);
			for (const trace of page.items) {
				listedTraceIds.push(trace.trace_id);
				if (trace.trace_id === traceIds[0]) {
					expect(trace.input_text).toHaveLength(200);
					expect(trace.input_retained_truncated).toBe(true);
					expect(trace.output_retained_truncated).toBe(true);
					expect(trace.input_excerpt_truncated).toBe(true);
				} else if (trace.trace_id === traceIds[1]) {
					expect(trace.input_text).toHaveLength(200);
					expect(trace.input_retained_truncated).toBeUndefined();
					expect(trace.output_retained_truncated).toBeUndefined();
					expect(trace.input_excerpt_truncated).toBe(true);
				} else {
					expect(trace.input_text).toBe("");
					expect(trace.output_text).toBe("");
				}
			}
			traceCursor = page.next_cursor;
		} while (traceCursor);
		expect(new Set(listedTraceIds)).toEqual(new Set(traceIds));

		let observationCursor: string | undefined;
		const listedObservationIds: string[] = [];
		do {
			const response = await request(
				`/v1/observations?project_id=${projectId}&filter[name]=${marker}&limit=1${observationCursor ? `&cursor=${observationCursor}` : ""}`,
			);
			expect(response.status).toBe(200);
			const raw = await response.text();
			const page = JSON.parse(raw) as {
				items: Array<{
					observation_id: string;
					input_text: string;
					output_text: string;
					metadata_truncated?: boolean;
				}>;
				next_cursor?: string;
			};
			expect(encoder.encode(raw).byteLength).toBeLessThanOrEqual(
				MAX_TRACE_RESPONSE_BYTES,
			);
			for (const observation of page.items) {
				listedObservationIds.push(observation.observation_id);
			}
			observationCursor = page.next_cursor;
		} while (observationCursor);
		expect(listedObservationIds).toHaveLength(spans.length);
		expect(new Set(listedObservationIds).size).toBe(spans.length);

		let detailCursor: string | undefined;
		const detailObservationIds: string[] = [];
		do {
			const response = await request(
				`/v1/traces/${traceIds[0]}?project_id=${projectId}${detailCursor ? `&cursor=${detailCursor}` : ""}`,
			);
			expect(response.status).toBe(200);
			const raw = await response.text();
			const page = JSON.parse(raw) as {
				observations: Array<{
					observation_id: string;
					input_text: string;
					output_text: string;
					input_retained_truncated?: boolean;
					output_retained_truncated?: boolean;
				}>;
				next_cursor?: string;
			};
			expect(encoder.encode(raw).byteLength).toBeLessThanOrEqual(
				MAX_TRACE_RESPONSE_BYTES,
			);
			for (const observation of page.observations) {
				detailObservationIds.push(observation.observation_id);
				expect(encoder.encode(observation.input_text).byteLength).toBe(
					MAX_RETAINED_TEXT_BYTES,
				);
				expect(
					encoder.encode(observation.output_text).byteLength,
				).toBeLessThanOrEqual(MAX_RETAINED_TEXT_BYTES);
				expect(observation.input_retained_truncated).toBe(true);
				expect(observation.output_retained_truncated).toBe(true);
			}
			detailCursor = page.next_cursor;
		} while (detailCursor);
		expect(detailObservationIds).toHaveLength(15);
		expect(new Set(detailObservationIds).size).toBe(15);

		for (const [traceId, overLimit] of [
			[traceIds[2]!, false],
			[traceIds[3]!, true],
		] as const) {
			const response = await request(
				`/v1/traces/${traceId}?project_id=${projectId}`,
			);
			expect(response.status).toBe(200);
			const raw = await response.text();
			const page = JSON.parse(raw) as {
				observations: Array<{ metadata: { truncated?: boolean } }>;
			};
			expect(encoder.encode(raw).byteLength).toBeLessThanOrEqual(
				MAX_TRACE_RESPONSE_BYTES,
			);
			expect(page.observations).toHaveLength(1);
			expect(page.observations[0]!.metadata.truncated === true).toBe(overLimit);
		}

		const events = await request(
			`/v1/traces/${traceIds[0]}/events?project_id=${projectId}`,
		);
		expect(events.status).toBe(200);
		const reader = events.body!.getReader();
		try {
			const snapshot = await readSseUntil(reader, "snapshot");
			expect(bytes(snapshot)).toBeLessThanOrEqual(sseMaxPendingBytes());
			expect(snapshot.snapshot_truncated).toBe(true);
			expect(snapshot.next_cursor).toEqual(expect.any(String));
			const snapshotObservations = snapshot.observations as Array<{
				input_retained_truncated?: boolean;
				output_retained_truncated?: boolean;
			}>;
			expect(snapshotObservations.length).toBeGreaterThan(0);
			expect(snapshotObservations.length).toBeLessThan(7);
			for (const observation of snapshotObservations) {
				expect(observation.input_retained_truncated).toBe(true);
				expect(observation.output_retained_truncated).toBe(true);
			}

			const liveIngest = await request("/v1/traces", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-glasshouse-project-id": projectId,
				},
				body: JSON.stringify({
					resource_spans: [
						{
							resource: { attributes: [] },
							scope_spans: [
								{ scope: { name: marker }, spans: [span(traceIds[0]!, 300)] },
							],
						},
					],
				}),
			});
			expect(liveIngest.status).toBe(200);
			const live = await readSseUntil(reader, "observation");
			expect(bytes(live)).toBeLessThanOrEqual(sseMaxPendingBytes());
			const liveObservation = live.observation as {
				input_retained_truncated?: boolean;
				output_retained_truncated?: boolean;
			};
			expect(liveObservation.input_retained_truncated).toBe(true);
			expect(liveObservation.output_retained_truncated).toBe(true);
		} finally {
			await reader.cancel();
		}
	});
});
