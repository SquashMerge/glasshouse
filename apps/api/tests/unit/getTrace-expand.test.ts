import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { Context } from "hono";
import type { ObservationRow, TraceRow } from "../../src/db/traces-query";
import { decodeTraceCursor } from "../../src/db/trace-cursor";
import { MAX_TRACE_RESPONSE_BYTES } from "../../src/db/trace-payload-bounds";
import { observationUsage, usageColumns } from "../../src/db/observation-usage";
import { presentObservationMetadata } from "../../src/db/observation-metadata";
import {
	presentListObservation,
	presentObservation,
} from "../../src/db/trace-presentation";
import { DetailObservation } from "../../src/schemas/traces";

const VALID_TRACE_ID = "0123456789abcdef0123456789abcdef";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const LEGACY_METADATA = JSON.stringify([
	{ key: "gen_ai.request.model", value: { stringValue: "gpt-4o" } },
]);
const ENVELOPE_METADATA = JSON.stringify({
	schema_version: 1,
	attributes: [{ key: "custom.key", value: { stringValue: "value" } }],
	prompt_provenance: { id: "support-agent", version: 7, content_hash: HASH },
});
const INVALID_METADATA = JSON.stringify({ schema_version: 2, attributes: [] });

const fakeTrace: TraceRow = {
	trace_id: VALID_TRACE_ID,
	organization_id: "00000000-0000-4000-8000-000000000001",
	project_id: "proj-1",
	name: "test",
	start_time: "2024-01-01 00:00:00.000",
	end_time: null,
	duration_ms: null,
	status: "ok",
	user_id: "",
	session_id: "",
	agent_id: "",
	agent_version: "",
	env: "production",
	tags: [],
	input_text: "",
	output_text: "",
	scores_summary: "",
};

const fakeObservations: ObservationRow[] = [
	{
		observation_id: "obs-legacy",
		trace_id: VALID_TRACE_ID,
		organization_id: "00000000-0000-4000-8000-000000000001",
		project_id: "proj-1",
		parent_observation_id: null,
		type: "generation",
		name: "legacy",
		start_time: "2024-01-01 00:00:00.000",
		end_time: null,
		duration_ms: null,
		status: "ok",
		model: "gpt-4o",
		input_text: "",
		output_text: "",
		metadata: LEGACY_METADATA,
	},
	{
		observation_id: "obs-envelope",
		trace_id: VALID_TRACE_ID,
		organization_id: "00000000-0000-4000-8000-000000000001",
		project_id: "proj-1",
		parent_observation_id: null,
		type: "generation",
		name: "envelope",
		start_time: "2024-01-01 00:00:00.500",
		end_time: null,
		duration_ms: null,
		status: "ok",
		model: "gpt-4o",
		input_text: "",
		output_text: "",
		metadata: ENVELOPE_METADATA,
	},
	{
		observation_id: "obs-invalid",
		trace_id: VALID_TRACE_ID,
		organization_id: "00000000-0000-4000-8000-000000000001",
		project_id: "proj-1",
		parent_observation_id: null,
		type: "span",
		name: "invalid",
		start_time: "2024-01-01 00:00:01.000",
		end_time: null,
		duration_ms: null,
		status: "ok",
		model: null,
		input_text: "",
		output_text: "",
		metadata: INVALID_METADATA,
	},
	{
		observation_id: "obs-non-generation",
		trace_id: VALID_TRACE_ID,
		organization_id: "00000000-0000-4000-8000-000000000001",
		project_id: "proj-1",
		parent_observation_id: null,
		type: "tool",
		name: "tool",
		start_time: "2024-01-01 00:00:01.500",
		end_time: null,
		duration_ms: null,
		status: "ok",
		model: null,
		input_text: "",
		output_text: "",
		metadata: ENVELOPE_METADATA,
	},
];

const getTraceMock = mock(async () => ({
	trace: fakeTrace,
	observations: fakeObservations,
}));
const usageQuery = mock(async () => ({
	json: async () => ({ rows: 0, data: [] }),
}));
const defaultClientMock = mock(() => ({ query: usageQuery }));

mock.module("../../src/db/traces-query", () => ({
	defaultClient: defaultClientMock,
	getTrace: getTraceMock,
	listTraces: mock(async () => ({ items: [], total: 0 })),
	listObservations: mock(async () => ({ items: [], total: 0 })),
}));

const { handleGetTrace } = await import("../../src/routes/traces");

beforeEach(() => {
	getTraceMock.mockClear();
	usageQuery.mockClear();
	defaultClientMock.mockClear();
});

function fakeContext(
	traceId = VALID_TRACE_ID,
	projectId = PROJECT_ID,
	observation_ids?: string,
): Context {
	const req = new Request(`http://x/v1/traces/${traceId}`, { method: "GET" });
	return {
		req: {
			valid: (target: string) =>
				target === "query"
					? { project_id: projectId, observation_ids }
					: { id: traceId },
			param: (name: string) => (name === "id" ? traceId : undefined),
			query: () => undefined,
			raw: req,
		},
		json: (data: unknown, status = 200) =>
			new Response(JSON.stringify(data), {
				status,
				headers: { "content-type": "application/json" },
			}),
		get: () => ({
			actor: "test",
			organizationId: "00000000-0000-4000-8000-000000000001",
		}),
	} as unknown as Context;
}

describe("REST Observation evidence boundary", () => {
	const stored = {
		...fakeObservations[0]!,
		...usageColumns(
			observationUsage(
				{
					kind: 3,
					attributes: [
						{ key: "llm.token_count.prompt", value: { intValue: 0 } },
					],
				},
				new Set(),
			),
		),
		retained_text_version: 1,
		input_pre_clip_bytes: 0,
		input_retained_bytes: 0,
		input_retention_clipped: false,
		usage: { arbitrary: "private" },
		retainedText: { arbitrary: "private" },
		retained_text: { arbitrary: "private" },
		usage_internal: "private",
	};

	async function read(overrides: Record<string, unknown>) {
		getTraceMock.mockResolvedValueOnce({
			trace: fakeTrace,
			observations: [{ ...stored, ...overrides }],
		});
		const response = await handleGetTrace(
			fakeContext(VALID_TRACE_ID, PROJECT_ID),
		);
		expect(response.status).toBe(200);
		const raw = await response.text();
		expect(raw).not.toContain("private");
		const observation = JSON.parse(raw).observations[0];
		expect(DetailObservation.parse(observation)).toEqual(observation);
		return observation;
	}

	it("strips storage and writer facts in shared presenters and emits only validated REST fields", async () => {
		expect(presentObservation(stored, presentObservationMetadata)).toEqual(
			presentObservation(fakeObservations[0]!, presentObservationMetadata),
		);
		expect(presentListObservation(stored, presentObservationMetadata)).toEqual(
			presentListObservation(fakeObservations[0]!, presentObservationMetadata),
		);
		const observation = await read({});
		expect(observation.usage.input_tokens).toEqual({
			status: "reported",
			source: "llm.token_count.prompt",
			count: 0,
		});
		expect(observation.retained_text.input).toEqual({
			pre_clip_bytes: 0,
			retained_bytes: 0,
			clipped: false,
		});
	});

	it("preserves generic datastore failures and only downgrades usage budgets", async () => {
		usageQuery.mockRejectedValueOnce(
			Object.assign(new Error("private"), { type: "MEMORY_LIMIT_EXCEEDED" }),
		);
		const over = await handleGetTrace(fakeContext());
		expect(over.status).toBe(200);
		const page = await over.json();
		expect(page.observations).toHaveLength(fakeObservations.length);
		expect(page.trace_usage.status).toBe("unavailable");
		expect(JSON.stringify(page)).not.toContain("private");
		usageQuery.mockRejectedValueOnce(new Error("private"));
		const failed = await handleGetTrace(fakeContext());
		expect(failed.status).toBe(500);
		expect(await failed.json()).toEqual({
			code: "INTERNAL",
			message: "Query failed; check server logs",
		});
	});

	it("counts the evidence itself toward ordinary and exact response limits", async () => {
		const ids = Array.from({ length: 7 }, (_, i) => String(i + 1).repeat(16));
		const get = (row: ObservationRow, output_text: string, exact = true) => {
			getTraceMock.mockResolvedValueOnce({
				trace: fakeTrace,
				observations: ids.map((observation_id) => ({
					...row,
					observation_id,
					output_text,
				})),
			});
			return handleGetTrace(
				fakeContext(
					VALID_TRACE_ID,
					PROJECT_ID,
					exact ? ids.join(",") : undefined,
				),
			);
		};
		const legacy = fakeObservations[0]!;
		const empty = await (await get(legacy, "")).text();
		const { trace_usage, ...previous } = JSON.parse(empty);
		expect(trace_usage.status).toBe("available");
		const overhead = Buffer.byteLength(empty);
		const roomBeforeSummary =
			MAX_TRACE_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(previous));
		const fitsWithoutSummary = "\u0001".repeat(
			Math.floor(roomBeforeSummary / (6 * ids.length)),
		);
		expect((await get(legacy, fitsWithoutSummary)).status).toBe(413);
		const bounded = await (await get(legacy, fitsWithoutSummary, false)).text();
		expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(
			MAX_TRACE_RESPONSE_BYTES,
		);
		const shorter = JSON.parse(bounded);
		expect(shorter.observations).toHaveLength(6);
		expect(shorter.response_truncated).toBe(true);
		expect(
			decodeTraceCursor(
				shorter.next_cursor,
				"trace-observations",
				PROJECT_ID,
				VALID_TRACE_ID,
			)?.id,
		).toBe(ids[5]);
		// Each control character takes six JSON bytes but only one retained byte.
		const text = "\u0001".repeat(
			Math.floor((MAX_TRACE_RESPONSE_BYTES - overhead) / (6 * ids.length)),
		);
		expect((await get(legacy, text)).status).toBe(200);
		expect((await get(stored, text)).status).toBe(413);
		const page = await (await get(stored, text, false)).json();
		expect(page.observations).toHaveLength(6);
		expect(page.response_truncated).toBe(true);
		expect(
			decodeTraceCursor(
				page.next_cursor,
				"trace-observations",
				PROJECT_ID,
				VALID_TRACE_ID,
			)?.id,
		).toBe(ids[5]);
	});

	it("omits unknown versions independently and never coerces malformed reports", async () => {
		for (const override of [
			{ usage_version: 2 },
			{ usage_invocation: "private" },
			{ usage_input_tokens_state: "private" },
			{ usage_input_tokens_state: "llm.token_count.total" },
			{ usage_input_tokens_state: "absent" },
			...[
				null,
				false,
				-1,
				1.5,
				"",
				" 0",
				"1e3",
				"9007199254740992",
				Number.MAX_SAFE_INTEGER + 1,
			].map((usage_input_tokens) => ({ usage_input_tokens })),
		]) {
			const observation = await read(override);
			expect(observation).not.toHaveProperty("usage");
			expect(observation.retained_text.input.pre_clip_bytes).toBe(0);
		}
		const observation = await read({ retained_text_version: 2 });
		expect(observation).not.toHaveProperty("retained_text");
		expect(observation.usage.input_tokens.count).toBe(0);
	});

	it("withholds incomplete, inconsistent or out-of-range retained measurements", async () => {
		for (const override of [
			{ input_retained_bytes: null },
			{ input_pre_clip_bytes: 1 },
			{ input_retention_clipped: "false" },
			{ input_retained_bytes: 8193, input_pre_clip_bytes: 8193 },
			{
				input_retained_bytes: 8188,
				input_pre_clip_bytes: 8200,
				input_retention_clipped: true,
			},
			{
				input_retained_bytes: 8192,
				input_pre_clip_bytes: 4_294_967_296,
				input_retention_clipped: true,
			},
		]) {
			expect((await read(override)).retained_text.input).toBeNull();
		}
	});
});

describe("handleGetTrace metadata envelopes", () => {
	it("rejects an oversized exact set instead of minting a general continuation", async () => {
		const ids = Array.from({ length: 7 }, (_, i) => String(i + 1).repeat(16));
		getTraceMock.mockResolvedValueOnce({
			trace: fakeTrace,
			observations: ids.map((observation_id) => ({
				...fakeObservations[0]!,
				observation_id,
				input_text: "\u0001".repeat(8192),
			})),
		});
		const response = await handleGetTrace(
			fakeContext(VALID_TRACE_ID, PROJECT_ID, ids.join(",")),
		);
		expect(response.status).toBe(413);
		expect(await response.json()).not.toHaveProperty("next_cursor");
	});

	it("bounds REST detail serialization before returning an oversized observation page", async () => {
		getTraceMock.mockResolvedValueOnce({
			trace: fakeTrace,
			observations: Array.from({ length: 100 }, (_, index) => ({
				...fakeObservations[0]!,
				observation_id: `large-${index}`,
				input_text: "界".repeat(8_000),
				output_text: "界".repeat(8_000),
				metadata: JSON.stringify({
					schema_version: 1,
					attributes: [
						{ key: "safe", value: { stringValue: "界".repeat(8_000) } },
					],
				}),
			})),
		});
		const response = await handleGetTrace(fakeContext());
		const raw = await response.text();
		expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(
			MAX_TRACE_RESPONSE_BYTES,
		);
		expect(JSON.parse(raw).response_truncated).toBe(true);
	});

	it("normalizes ClickHouse timestamps to the documented RFC3339 contract", async () => {
		const res = await handleGetTrace(fakeContext());
		const body = (await res.json()) as {
			trace: { start_time: string };
			observations: Array<{ start_time: string }>;
		};
		expect(body.trace.start_time).toBe("2024-01-01T00:00:00.000Z");
		expect(body.observations[0]?.start_time).toBe("2024-01-01T00:00:00.000Z");
	});

	it("reads legacy arrays as typed attributes with null prompt provenance", async () => {
		const res = await handleGetTrace(fakeContext());
		const body = (await res.json()) as {
			observations: Array<{ observation_id: string; metadata: unknown }>;
		};
		expect(
			body.observations.find(
				(observation) => observation.observation_id === "obs-legacy",
			)?.metadata,
		).toEqual({
			schema_version: 1,
			attributes: [
				{ key: "gen_ai.request.model", value: { stringValue: "gpt-4o" } },
			],
			prompt_provenance: null,
		});
	});

	it("exposes a persisted envelope and its exact typed provenance", async () => {
		const res = await handleGetTrace(fakeContext());
		const body = (await res.json()) as {
			observations: Array<{ observation_id: string; metadata: unknown }>;
		};
		expect(
			body.observations.find(
				(observation) => observation.observation_id === "obs-envelope",
			)?.metadata,
		).toEqual({
			schema_version: 1,
			attributes: [{ key: "custom.key", value: { stringValue: "value" } }],
			prompt_provenance: {
				id: "support-agent",
				version: 7,
				content_hash: HASH,
			},
		});
	});

	it("fails closed for invalid persisted envelopes", async () => {
		const res = await handleGetTrace(fakeContext());
		const body = (await res.json()) as {
			observations: Array<{ observation_id: string; metadata: unknown }>;
		};
		expect(
			body.observations.find(
				(observation) => observation.observation_id === "obs-invalid",
			)?.metadata,
		).toEqual({
			schema_version: 1,
			attributes: [],
			prompt_provenance: null,
		});
	});

	it("does not expose persisted provenance on a non-generation observation", async () => {
		const res = await handleGetTrace(fakeContext());
		const body = (await res.json()) as {
			observations: Array<{ observation_id: string; metadata: unknown }>;
		};
		expect(
			body.observations.find(
				(observation) => observation.observation_id === "obs-non-generation",
			)?.metadata,
		).toEqual({
			schema_version: 1,
			attributes: [{ key: "custom.key", value: { stringValue: "value" } }],
			prompt_provenance: null,
		});
	});

	it("returns 404 when the trace is absent", async () => {
		getTraceMock.mockResolvedValueOnce({ trace: null, observations: [] });
		const res = await handleGetTrace(fakeContext());
		expect(res.status).toBe(404);
		expect(usageQuery).not.toHaveBeenCalled();
		expect(((await res.json()) as { code: string }).code).toBe("NOT_FOUND");
	});

	it("scopes a trace lookup to the requested project", async () => {
		const res = await handleGetTrace(fakeContext(VALID_TRACE_ID, PROJECT_ID));
		expect(res.status).toBe(200);
		expect(getTraceMock).toHaveBeenCalledWith(
			expect.anything(),
			"00000000-0000-4000-8000-000000000001",
			VALID_TRACE_ID,
			PROJECT_ID,
			expect.any(AbortSignal),
			undefined,
			undefined,
			"rest-detail",
		);
	});

	it("returns the same 404 for a trace owned by another project", async () => {
		getTraceMock.mockResolvedValueOnce({ trace: null, observations: [] });
		const res = await handleGetTrace(fakeContext(VALID_TRACE_ID, PROJECT_ID));
		expect(res.status).toBe(404);
		expect(getTraceMock).toHaveBeenCalledWith(
			expect.anything(),
			"00000000-0000-4000-8000-000000000001",
			VALID_TRACE_ID,
			PROJECT_ID,
			expect.any(AbortSignal),
			undefined,
			undefined,
			"rest-detail",
		);
	});
});
