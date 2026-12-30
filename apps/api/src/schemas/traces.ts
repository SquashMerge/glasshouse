// schemas/traces.ts
import { z } from "@hono/zod-openapi";
import { ErrorEnvelope, NotImplementedError, PageQuery } from "./common.js";
import { discoveryKeys, discoveryValue } from "../db/trace-discovery.js";
import { MAX_TRACE_USAGE_OBSERVATIONS } from "../db/trace-usage.js";
import { traceTime, traceUTC } from "../db/trace-cursor.js";
import {
	MAX_RETAINED_TEXT_BYTES,
	MAX_TRACE_DETAIL_OBSERVATIONS,
} from "../db/trace-payload-bounds.js";
import {
	invocationStates,
	missingTokenStates,
	tokenSources,
} from "../db/observation-evidence-read.js";
import { SpanId } from "./otlp.js";

const TraceCursorQuery = z
	.string()
	.min(1)
	.max(2048)
	.regex(/^[A-Za-z0-9_-]+$/)
	.optional()
	.openapi({
		param: {
			name: "cursor",
			in: "query",
			description:
				"Opaque keyset cursor from next_cursor. Reuse with the same endpoint, organization, Project and filters. Live results; restart on filter changes. Do not combine with a positive v1 offset.",
		},
	});

const TraceDetailCursorQuery = z
	.string()
	.min(1)
	.max(2048)
	.regex(/^[A-Za-z0-9_-]+$/)
	.optional()
	.openapi({
		param: {
			name: "cursor",
			in: "query",
			description:
				"Opaque, project- and trace-scoped keyset cursor from next_cursor.",
		},
	});

export const TraceStatus = z.enum(["ok", "error"]).openapi("TraceStatus");
const ExactTime = z
	.string()
	.regex(/^\d{1,20}$/)
	.nullable()
	.optional()
	.openapi({
		description:
			"Exact source nanoseconds as a decimal string; null for legacy/internal rows without source precision.",
	});
const RetainedCount = z.number().int().min(0).max(4_294_967_295).optional();
const RetainedAttributes = z
	.array(
		z.object({
			key: z.string().optional(),
			value: z.record(z.string(), z.unknown()).optional(),
		}),
	)
	.optional();
const RetainedContext = z.object({
	attributes: RetainedAttributes,
	dropped_attributes_count: RetainedCount,
});
export const OtlpDetail = z
	.object({
		schema_version: z.literal(1),
		truncated: z.boolean().optional(),
		resource: RetainedContext.optional(),
		resource_schema_url: z.string().optional(),
		scope: RetainedContext.extend({
			name: z.string().optional(),
			version: z.string().optional(),
		}).optional(),
		scope_schema_url: z.string().optional(),
		kind: z.number().int().min(0).max(5).optional(),
		flags: RetainedCount,
		trace_state: z.string().optional(),
		dropped_attributes_count: RetainedCount,
		dropped_events_count: RetainedCount,
		dropped_links_count: RetainedCount,
		status: z
			.object({
				code: z.number().int().min(0).max(2).optional(),
				message: z.string().optional(),
			})
			.optional(),
		attributes: RetainedAttributes,
		events: z
			.array(
				RetainedContext.extend({
					name: z.string().optional(),
					time_unix_nano: ExactTime,
				}),
			)
			.optional(),
		links: z
			.array(
				RetainedContext.extend({
					trace_id: z.string().optional(),
					span_id: z.string().optional(),
					trace_state: z.string().optional(),
					flags: RetainedCount,
				}),
			)
			.optional(),
	})
	.catchall(z.unknown())
	.openapi("OtlpDetail", {
		description:
			"Redacted OTLP resource/scope, schema URLs, attributes, kind, flags, trace_state, status, events, links and dropped counts. Event times are exact decimal nanosecond strings. Bounded to 32 KiB; truncated signals omitted or shortened content, distinct from source dropped counts. Only returned in trace detail/SSE, not lists.",
	});

export const Trace = z
	.object({
		trace_id: z.string(),
		start_time_unix_nano: ExactTime,
		end_time_unix_nano: ExactTime,
		duration_nano: ExactTime,
		project_id: z.string(),
		name: z.string(),
		start_time: z.string().datetime(),
		end_time: z.string().datetime().nullable().optional(),
		duration_ms: z.number().nullable().optional(),
		status: TraceStatus,
		user_id: z.string().default(""),
		session_id: z.string().default(""),
		agent_id: z.string().default(""),
		agent_version: z.string().default(""),
		env: z.string(),
		tags: z.array(z.string()).default([]),
		input_text: z.string().default(""),
		output_text: z.string().default(""),
		input_retained_truncated: z.boolean().optional(),
		output_retained_truncated: z.boolean().optional(),
		input_excerpt_truncated: z.boolean().optional(),
		output_excerpt_truncated: z.boolean().optional(),
	})
	.openapi("Trace");

export const TraceList = z
	.object({
		items: z.array(Trace),
		total: z.number().int(),
		response_truncated: z.boolean().optional(),
		next_cursor: z.string().optional(),
	})
	.openapi("TraceList");

const ProjectIdQuery = z
	.string()
	.uuid()
	.toLowerCase()
	.openapi({ param: { name: "project_id", in: "query" } });

export const TraceDetailQuery = z
	.object({
		expand: z.string().optional(),
		project_id: ProjectIdQuery,
		observation_id: SpanId.optional().openapi({
			description:
				"Return only this canonical retained observation within the requested Project and trace, or 404 if unavailable. Cannot be combined with cursor or observation_ids.",
		}),
		cursor: TraceDetailCursorQuery,
		observation_ids: z
			.string()
			.max(MAX_TRACE_DETAIL_OBSERVATIONS * 17 - 1)
			.regex(/^[0-9a-f]{16}(,[0-9a-f]{16})*$/)
			.refine((value) => {
				const ids = value.split(",");
				return ids.length === new Set(ids).size;
			})
			.optional()
			.openapi({
				description: `Exact lookup of 1–${MAX_TRACE_DETAIL_OBSERVATIONS} distinct comma-separated lowercase OTLP span IDs within this trace. Returns matching canonical observations and the complete trace summary. No cursor or observation_id; reduce the batch on 413.`,
			}),
	})
	.strict()
	.refine(
		({ cursor, observation_id, observation_ids }) =>
			[cursor, observation_id, observation_ids].filter(Boolean).length <= 1,
	);

export const TraceEventsQuery = z
	.object({ project_id: ProjectIdQuery })
	.strict();
const filterText = z.string().min(1).max(256).optional();
const exactLabel = z.string().min(1).max(128).regex(discoveryValue).optional();
const timeBound = traceTime.optional().openapi({
	description:
		"Inclusive UTC start bound, 1970–2299, seconds or up to three fractional digits. ISO Z or legacy space-separated UTC.",
});
const listQuery = PageQuery.extend({
	...Object.fromEntries(
		discoveryKeys.map((key) => [`filter[${key}]`, exactLabel]),
	),
	"filter[time.from]": timeBound,
	"filter[time.to]": timeBound,
	"filter[env]": exactLabel,
	"filter[agent_id]": filterText,
	"filter[name]": filterText,
	"filter[input_text]": filterText,
	"filter[status]": z.enum(["ok", "error"]).optional(),
	"filter[duration]": z
		.string()
		.max(32)
		.regex(/^\s*(?:<=|<|>=|>|=)?\s*\d+(?:\.\d+)?\s*$/)
		.optional(),
	limit: PageQuery.shape.limit.openapi({
		param: {
			name: "limit",
			in: "query",
			description:
				"Default 50. Zero is allowed. Values above 200 are clamped to 200; malformed, fractional, or negative values return 400.",
		},
	}),
	offset: PageQuery.shape.offset.openapi({
		param: {
			name: "offset",
			in: "query",
			description:
				"v1 offset pagination. Defaults to 0. A malformed, fractional, negative, or offset above 2147483647 returns 400.",
		},
	}),
	project_id: ProjectIdQuery,
	cursor: TraceCursorQuery,
}).strict();

function validList(value: z.infer<typeof listQuery>, observations: boolean) {
	if (value.cursor && (value.offset ?? 0) > 0) return false;
	const from = value["filter[time.from]"];
	const to = value["filter[time.to]"];
	const span =
		from && to
			? Date.parse(traceUTC(to)) - Date.parse(traceUTC(from))
			: undefined;
	if (span !== undefined && span < 0) return false;
	const count = discoveryKeys.filter((key) =>
		Object.hasOwn(value, `filter[${key}]`),
	).length;
	if (!count && !(observations && value["filter[env]"])) return true;
	return (
		count + Number(!!value["filter[env]"]) <= 6 &&
		span !== undefined &&
		span <= 7 * 86_400_000
	);
}
export const TraceListQuery = listQuery
	.extend({ "filter[q]": filterText, "filter[scores]": filterText })
	.refine(
		(value) =>
			validList(value, false) &&
			!(value["filter[q]"] && value["filter[input_text]"]),
	);
export const ObservationListQuery = listQuery
	.extend({
		"filter[model]": filterText,
		"filter[trace_id]": filterText,
		"filter[type]": z.enum(["span", "event", "generation", "tool"]).optional(),
	})
	.refine((value) => validList(value, true));

export const PromptProvenance = z
	.object({
		id: z
			.string()
			.max(64)
			.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
		version: z.number().int().positive().refine(Number.isSafeInteger),
		content_hash: z.string().regex(/^[0-9a-f]{64}$/),
	})
	.strict()
	.openapi("PromptProvenance");

export const ObservationMetadata = z
	.object({
		schema_version: z.literal(1),
		attributes: z.array(
			z.object({
				key: z.string(),
				value: z
					.union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
					.optional(),
			}),
		),
		prompt_provenance: PromptProvenance.nullable(),
		truncated: z.boolean().optional(),
	})
	.strict()
	.openapi("ObservationMetadata");

export const Observation = z
	.object({
		observation_id: z.string(),
		start_time_unix_nano: ExactTime,
		end_time_unix_nano: ExactTime,
		duration_nano: ExactTime,
		otlp: OtlpDetail.nullable().optional(),
		trace_id: z.string(),
		project_id: z.string(),
		parent_observation_id: z.string().nullable().optional(),
		type: z.enum(["span", "event", "generation", "tool"]),
		name: z.string(),
		start_time: z.string().datetime(),
		end_time: z.string().datetime().nullable().optional(),
		duration_ms: z.number().nullable().optional(),
		status: TraceStatus,
		model: z.string().nullable().optional(),
		input_text: z.string().default(""),
		output_text: z.string().default(""),
		input_retained_truncated: z.boolean().optional(),
		output_retained_truncated: z.boolean().optional(),
		input_excerpt_truncated: z.boolean().optional(),
		output_excerpt_truncated: z.boolean().optional(),
		metadata_truncated: z.boolean().optional(),
		metadata: ObservationMetadata,
	})
	.openapi("Observation");

const MissingTokenCount = z
	.object({ status: z.enum(missingTokenStates) })
	.strict()
	.openapi("MissingTokenCount");

function tokenFact<const T extends readonly string[]>(sources: T) {
	return z.union([
		z
			.object({
				status: z.literal("reported"),
				count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
				source: z.enum(sources),
			})
			.strict(),
		MissingTokenCount,
	]);
}

const ObservationUsage = z
	.object({
		schema_version: z.literal(1),
		invocation: z.enum(invocationStates),
		input_tokens: tokenFact(tokenSources.input_tokens),
		output_tokens: tokenFact(tokenSources.output_tokens),
		cache_read_input_tokens: tokenFact(tokenSources.cache_read_input_tokens),
		cache_write_input_tokens: tokenFact(tokenSources.cache_write_input_tokens),
		reasoning_tokens: tokenFact(tokenSources.reasoning_tokens),
		total_tokens: tokenFact(tokenSources.total_tokens),
	})
	.strict()
	.openapi("ObservationUsage", {
		description:
			"Reported by this Observation only, independent of invocation classification. Not proof of execution, eligibility or billing. No inferred totals. Omitted for unknown evidence versions.",
	});

export const coverageCount = z
	.number()
	.int()
	.min(0)
	.max(MAX_TRACE_USAGE_OBSERVATIONS);
export const TraceTokenCoverage = z
	.object({
		reported_sum: z
			.string()
			.regex(/^(0|[1-9]\d{0,19})$/)
			.nullable(),
		eligible: coverageCount,
		contributing: coverageCount,
		absent: coverageCount,
		invalid: coverageCount,
		duplicate: coverageCount,
		conflict: coverageCount,
		ambiguous: coverageCount,
	})
	.strict()
	.openapi("TraceTokenCoverage", {
		description:
			"Exact decimal sum of contributing reports only, null if none. Eligible confirmed Observations partition into contributing, absent, invalid, duplicate, conflict and topology-ambiguous (withheld first). Never inferred from another field.",
	});

const traceUsageOrigin = {
	schema_version: z.literal(1),
	source: z.literal("trace_derived"),
	scope: z.literal("retained_trace"),
	read_started_at: z.string().datetime().openapi({
		description: "API query start time, not a snapshot or ingestion watermark.",
	}),
};
export const TraceUsage = z
	.discriminatedUnion("status", [
		z.strictObject({
			...traceUsageOrigin,
			status: z.literal("unavailable"),
			reason: z.literal("budget_exceeded"),
		}),
		z.strictObject({
			...traceUsageOrigin,
			status: z.literal("available"),
			observations: coverageCount,
			excluded: coverageCount,
			unproven: coverageCount,
			unknown: coverageCount,
			eligible: coverageCount,
			ambiguous: coverageCount,
			contributing: coverageCount,
			input_tokens: TraceTokenCoverage,
			output_tokens: TraceTokenCoverage,
			cache_read_input_tokens: TraceTokenCoverage,
			cache_write_input_tokens: TraceTokenCoverage,
			reasoning_tokens: TraceTokenCoverage,
			total_tokens: TraceTokenCoverage,
		}),
	])
	.openapi("TraceUsage", {
		description:
			"Live evidence across the whole retained Trace regardless of page or selection. Available means the bounded scan succeeded, not complete reporting or proof of execution or billing. Unknown includes legacy or malformed reports. Contributing counts eligible Observations supplying any included field. Late data or retention can change a later read.",
	});
export type TraceUsage = z.infer<typeof TraceUsage>;

const RetainedTextMeasurement = z
	.object({
		pre_clip_bytes: z.number().int().min(0).max(4_294_967_295),
		retained_bytes: z.number().int().min(0).max(MAX_RETAINED_TEXT_BYTES),
		clipped: z.boolean(),
	})
	.strict()
	.openapi("RetainedTextMeasurement");

const ObservationRetainedText = z
	.object({
		schema_version: z.literal(1),
		input: RetainedTextMeasurement.nullable(),
		output: RetainedTextMeasurement.nullable(),
	})
	.strict()
	.openapi("ObservationRetainedText", {
		description:
			"UTF-8 bytes after redaction, before and after the first Glasshouse retention clip. Null means unknown, not empty. Omitted for unknown evidence versions.",
	});

export const DetailObservation = Observation.extend({
	usage: ObservationUsage.optional(),
	retained_text: ObservationRetainedText.optional(),
}).openapi("DetailObservation");

export const ObservationList = z
	.object({
		items: z.array(Observation),
		total: z.number().int(),
		response_truncated: z.boolean().optional(),
		next_cursor: z.string().optional(),
	})
	.openapi("ObservationList");

export const TraceStubResponses = {
	501: {
		description: "Not implemented",
		content: { "application/json": { schema: NotImplementedError } },
	},
	404: {
		description: "Trace not found",
		content: { "application/json": { schema: ErrorEnvelope } },
	},
};
