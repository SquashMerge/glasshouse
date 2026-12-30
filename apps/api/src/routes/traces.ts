import { createRoute } from "@hono/zod-openapi";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
	Trace,
	TraceUsage,
	TraceList,
	TraceStubResponses,
	DetailObservation,
	ObservationList,
	TraceDetailQuery,
	TraceListQuery,
	ObservationListQuery,
} from "../schemas/traces.js";
import { ErrorEnvelope, TraceIdParam } from "../schemas/common.js";
import {
	defaultClient,
	getTrace as queryGetTrace,
	listTraces as queryListTraces,
	listObservations as queryListObservations,
} from "../db/traces-query.js";
import { presentObservationMetadata } from "../db/observation-metadata.js";
import { presentObservationEvidence } from "../db/observation-evidence-read.js";
import { readTraceUsage } from "../db/trace-usage.js";
import { trustedTenant } from "../tenancy.js";
import { discoveryKeys } from "../db/trace-discovery.js";
import { logger } from "../lib/logger.js";
import {
	fitResponseItems,
	MAX_TRACE_RESPONSE_BYTES,
	utf8ByteLength,
} from "../db/trace-payload-bounds.js";
import { presentObservation, presentTrace } from "../db/trace-presentation.js";
import {
	decodeTraceCursor,
	encodeTraceCursor,
	InvalidTraceCursorError,
	traceCursorBinding,
} from "../db/trace-cursor.js";

function exactFilters(c: Context, observations = false) {
	const tokens: string[] = [];
	for (const key of discoveryKeys) {
		const value = c.req.query(`filter[${key}]`);
		if (value) tokens.push(`${key}=${value}`);
	}
	const env = c.req.query("filter[env]");
	if (env && (tokens.length || observations)) tokens.push(`env=${env}`);
	return tokens.length ? tokens : undefined;
}

function listFailure(c: Context, err: unknown, discovery?: string[]) {
	if (err instanceof InvalidTraceCursorError)
		return c.json({ code: "BAD_REQUEST", message: err.message }, 400);
	if (
		discovery &&
		err instanceof Error &&
		"type" in err &&
		[
			"TOO_MANY_ROWS",
			"TOO_MANY_BYTES",
			"SET_SIZE_LIMIT_EXCEEDED",
			"TIMEOUT_EXCEEDED",
			"MEMORY_LIMIT_EXCEEDED",
		].includes(String(err.type))
	)
		return c.json(
			{
				code: "PAYLOAD_TOO_LARGE",
				message: "Discovery budget exceeded; narrow the time window or filters",
			},
			413,
		);
	logger.error("trace.list_failed", new Error("Trace query failed"));
	return c.json(
		{ code: "INTERNAL", message: "Query failed; check server logs" },
		500,
	);
}

function getPagination(c: Context): {
	limit: number;
	cursor?: string;
	offset: number;
	projectId: string;
} {
	const {
		limit: requestedLimit = 50,
		cursor,
		offset = 0,
		project_id: projectId,
	} = (
		c.req as {
			valid: (target: "query") => {
				limit?: number;
				cursor?: string;
				offset?: number;
				project_id: string;
			};
		}
	).valid("query");
	return { limit: Math.min(requestedLimit, 200), cursor, offset, projectId };
}

function boundedListResponse<
	T extends { start_time: string; trace_id: string },
>(
	c: Context,
	items: readonly T[],
	total: number,
	nextCursor: { start_time: string; id: string } | undefined,
	cursorKind: "traces" | "observations",
	projectId: string,
	itemId: (item: T) => string,
	binding: string,
) {
	const responseFor = (candidate: readonly T[]) => {
		const responseTruncated = candidate.length < items.length;
		const last = candidate.at(-1);
		const pageCursor = responseTruncated
			? last
				? {
						start_time: last.start_time,
						id: itemId(last),
						...(cursorKind === "observations" ? { trace: last.trace_id } : {}),
					}
				: undefined
			: nextCursor;
		return {
			items: candidate,
			total,
			...(responseTruncated ? { response_truncated: true } : {}),
			...(pageCursor
				? {
						next_cursor: encodeTraceCursor(
							cursorKind,
							projectId,
							pageCursor,
							undefined,
							binding,
						),
					}
				: {}),
		};
	};
	const bounded = fitResponseItems(items, responseFor);
	const response = responseFor(bounded.items);
	if (
		(items.length > 0 && bounded.items.length === 0) ||
		utf8ByteLength(JSON.stringify(response)) > MAX_TRACE_RESPONSE_BYTES
	) {
		return c.json(
			{ code: "PAYLOAD_TOO_LARGE", message: "Response exceeds byte limit" },
			413,
		);
	}
	return c.json(response);
}

const discoveryDescription =
	" Session, agent_version, resource.* and attr.* filters require both inclusive UTC observation start bounds at most 7 days apart. At most 6 exact labels including env, case-sensitive strings, no duplicate or unknown parameters. All labels must match the same canonical observation. Normalized session, environment and version prefer the span over its resource; explicit resource/span keys never fall back. Observations without discovery labels are excluded. Discovery is live, not a snapshot: totals may change; restart and deduplicate after late data. Cursors bind scope and filters. ClickHouse limits per discovery query: 10,000 candidate trace IDs per set, 500,000 rows read, 256 MiB read, 10 seconds. On 413 narrow the window or add selective labels.";

export const listTraces = createRoute({
	method: "get",
	path: "/v1/traces",
	tags: ["traces"],
	summary: "List traces",
	description:
		"One logical trace per Project and trace ID ordered by start_time DESC, trace_id DESC. Root metadata and complete bounds; name/status/duration filter the logical row. Time and env alone filter that row, with discovery they apply to the matching observation. Raw UTF-8 JSON capped at 256 KiB; response_truncated and next_cursor preserve continuation. Input/output excerpts: 200 Unicode code points." +
		discoveryDescription,
	security: [{ basicAuth: [] }],
	request: { query: TraceListQuery },
	responses: {
		200: {
			description: "OK",
			content: { "application/json": { schema: TraceList } },
		},
		400: {
			description: "Invalid filters, discovery window or pagination parameters",
			content: { "application/json": { schema: ErrorEnvelope } },
		},
		413: {
			description: "Response byte limit or discovery read budget exceeded",
			content: { "application/json": { schema: ErrorEnvelope } },
		},
		...TraceStubResponses,
	},
});

export async function handleListTraces(c: Context): Promise<Response> {
	const { limit, cursor: encodedCursor, offset, projectId } = getPagination(c);
	const q = c.req.query("filter[q]");
	const filters = {
		discovery: exactFilters(c),
		organization_id: trustedTenant(c).organizationId,
		project_id: projectId,
		agent_id: c.req.query("filter[agent_id]") ?? undefined,
		env: c.req.query("filter[env]") ?? undefined,
		time_from: c.req.query("filter[time.from]") ?? undefined,
		time_to: c.req.query("filter[time.to]") ?? undefined,
		name: c.req.query("filter[name]") ?? undefined,
		status: c.req.query("filter[status]") ?? undefined,
		duration: c.req.query("filter[duration]") ?? undefined,
		scores: c.req.query("filter[scores]") ?? undefined,
		input_text: q ?? c.req.query("filter[input_text]") ?? undefined,
	};
	try {
		const binding = traceCursorBinding(filters);
		const cursor = decodeTraceCursor(
			encodedCursor,
			"traces",
			projectId,
			undefined,
			binding,
		);
		const { items, total, next_cursor } = await queryListTraces(
			defaultClient(),
			filters,
			limit,
			cursor,
			offset,
		);
		const presented = items.map(presentTrace);
		return boundedListResponse(
			c,
			presented,
			total,
			next_cursor,
			"traces",
			projectId,
			(trace) => trace.trace_id,
			binding,
		);
	} catch (err) {
		return listFailure(c, err, filters.discovery);
	}
}

export const getTrace = createRoute({
	method: "get",
	path: "/v1/traces/{id}",
	tags: ["traces"],
	summary: "Get a trace",
	description:
		"Fetch a project- and trace-scoped observation page in stable start_time, observation_id order. The embedded trace input/output remain 200-Unicode-code-point excerpts; each observation detail field contains the full retained value, capped at 8 KiB UTF-8, and truncation flags report source or legacy read-time clipping. The raw UTF-8 JSON body is capped at 256 KiB; response_truncated and a project- and trace-scoped next_cursor preserve byte-truncated continuation. Legacy metadata arrays are exposed as attributes with null prompt provenance, while invalid or oversized persisted metadata fails closed.",
	security: [{ basicAuth: [] }],
	request: {
		params: TraceIdParam,
		query: TraceDetailQuery,
	},
	responses: {
		200: {
			description: "OK",
			content: {
				"application/json": {
					schema: z.object({
						trace: Trace,
						trace_usage: TraceUsage,
						observations: z.array(DetailObservation),
						response_truncated: z.boolean().optional(),
						next_cursor: z.string().optional(),
					}),
				},
			},
		},
		404: {
			description: "Trace or requested observation not found",
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							code: { type: "string" },
							message: { type: "string" },
						},
					},
				},
			},
		},
		400: {
			description: "Invalid Project, cursor or observation selector",
			content: { "application/json": { schema: ErrorEnvelope } },
		},
		413: {
			description: "A response cannot fit within the raw UTF-8 byte limit",
			content: { "application/json": { schema: ErrorEnvelope } },
		},
	},
});

export async function handleGetTrace(c: Context): Promise<Response> {
	const traceId = c.req.param("id")!;
	const {
		project_id: projectId,
		cursor: encodedCursor,
		observation_id: observationId,
		observation_ids,
	} = (
		c.req as {
			valid: (target: "query") => z.infer<typeof TraceDetailQuery>;
		}
	).valid("query");
	const ids = observationId ? [observationId] : observation_ids?.split(",");
	try {
		const cursor = decodeTraceCursor(
			encodedCursor,
			"trace-observations",
			projectId,
			traceId,
		);
		const client = defaultClient();
		const { organizationId } = trustedTenant(c);
		const { trace, observations, next_cursor } = await queryGetTrace(
			client,
			organizationId,
			traceId,
			projectId,
			c.req.raw.signal,
			cursor,
			ids,
			"rest-detail",
		);
		if (observationId && (!trace || !observations.length)) {
			return c.json(
				{ code: "NOT_FOUND", message: "Observation unavailable" },
				404,
			);
		}
		if (!trace) {
			return c.json(
				{ code: "NOT_FOUND", message: `Trace ${traceId} not found` },
				404,
			);
		}
		const trace_usage = await readTraceUsage(
			client,
			{
				organization_id: organizationId,
				project_id: projectId,
				trace_id: traceId,
			},
			c.req.raw.signal,
		);
		const presentedTrace = presentTrace(trace);
		const presentedObservations = observations.map((observation) => ({
			...presentObservation(observation, presentObservationMetadata),
			...presentObservationEvidence(observation),
		}));
		const responseFor = (
			candidate: ReadonlyArray<(typeof presentedObservations)[number]>,
		) => {
			const responseTruncated = candidate.length < presentedObservations.length;
			const hasMore = responseTruncated || next_cursor !== undefined;
			const last = candidate.at(-1);
			return {
				trace: presentedTrace,
				trace_usage,
				observations: candidate,
				...(responseTruncated ? { response_truncated: true } : {}),
				...(last && hasMore
					? {
							next_cursor: encodeTraceCursor(
								"trace-observations",
								projectId,
								{
									start_time: last.start_time,
									id: last.observation_id,
								},
								traceId,
							),
						}
					: {}),
			};
		};
		const bounded = fitResponseItems(
			presentedObservations,
			responseFor,
			MAX_TRACE_RESPONSE_BYTES,
		);
		const response = responseFor(bounded.items);
		if (
			(ids && response.response_truncated) ||
			(presentedObservations.length > 0 && bounded.items.length === 0) ||
			utf8ByteLength(JSON.stringify(response)) > MAX_TRACE_RESPONSE_BYTES
		) {
			return c.json(
				{ code: "PAYLOAD_TOO_LARGE", message: "Response exceeds byte limit" },
				413,
			);
		}
		return c.json(response);
	} catch (err) {
		c.req.raw.signal.throwIfAborted();
		if (err instanceof InvalidTraceCursorError)
			return c.json({ code: "BAD_REQUEST", message: err.message }, 400);
		logger.error("trace.detail_failed", new Error("Trace query failed"));
		return c.json(
			{ code: "INTERNAL", message: "Query failed; check server logs" },
			500,
		);
	}
}

export const listObservations = createRoute({
	method: "get",
	path: "/v1/observations",
	tags: ["traces"],
	summary: "List observations (spans)",
	description:
		"Distinct observations per Project, trace and span, ordered by start_time DESC, observation_id DESC, trace_id DESC. All predicates apply to one canonical observation. env also requires the discovery bounds. Raw UTF-8 JSON capped at 256 KiB; response_truncated and next_cursor preserve continuation. Input/output excerpts: 200 Unicode code points." +
		discoveryDescription,
	security: [{ basicAuth: [] }],
	request: { query: ObservationListQuery },
	responses: {
		200: {
			description: "OK",
			content: { "application/json": { schema: ObservationList } },
		},
		400: {
			description: "Invalid filters, discovery window or pagination parameters",
			content: { "application/json": { schema: ErrorEnvelope } },
		},
		413: {
			description: "Response byte limit or discovery read budget exceeded",
			content: { "application/json": { schema: ErrorEnvelope } },
		},
		...TraceStubResponses,
	},
});

export async function handleListObservations(c: Context): Promise<Response> {
	const { limit, cursor: encodedCursor, offset, projectId } = getPagination(c);
	const filters = {
		discovery: exactFilters(c, true),
		organization_id: trustedTenant(c).organizationId,
		project_id: projectId,
		agent_id: c.req.query("filter[agent_id]") ?? undefined,
		trace_id: c.req.query("filter[trace_id]") ?? undefined,
		type: c.req.query("filter[type]") ?? undefined,
		time_from: c.req.query("filter[time.from]") ?? undefined,
		time_to: c.req.query("filter[time.to]") ?? undefined,
		name: c.req.query("filter[name]") ?? undefined,
		status: c.req.query("filter[status]") ?? undefined,
		duration: c.req.query("filter[duration]") ?? undefined,
		model: c.req.query("filter[model]") ?? undefined,
		input_text: c.req.query("filter[input_text]") ?? undefined,
	};
	try {
		const binding = traceCursorBinding(filters);
		const cursor = decodeTraceCursor(
			encodedCursor,
			"observations",
			projectId,
			undefined,
			binding,
		);
		const { items, total, next_cursor } = await queryListObservations(
			defaultClient(),
			filters,
			limit,
			cursor,
			offset,
		);
		const presented = items.map((observation) =>
			presentObservation(observation, presentObservationMetadata),
		);
		return boundedListResponse(
			c,
			presented,
			total,
			next_cursor,
			"observations",
			projectId,
			(observation) => observation.observation_id,
			binding,
		);
	} catch (err) {
		return listFailure(c, err, filters.discovery);
	}
}
