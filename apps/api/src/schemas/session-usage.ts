import { z } from "@hono/zod-openapi";
import { tokenFields } from "../db/observation-evidence-read.js";
import { traceTime, traceUTC } from "../db/trace-cursor.js";
import { discoveryValue } from "../db/trace-discovery.js";
import { type ErrorCode, ErrorEnvelope } from "./common.js";
import { coverageCount, TraceTokenCoverage } from "./traces.js";

const bound = traceTime.openapi({
	description:
		"Inclusive Observation start in UTC (1970–2299). ISO Z or space-separated UTC, zero to three fractional digits.",
});
export const SessionUsageQuery = z
	.strictObject({
		project_id: z
			.string()
			.uuid()
			.toLowerCase()
			.openapi({ example: "550e8400-e29b-41d4-a716-446655440000" }),
		"filter[session_id]": z
			.string()
			.min(1)
			.max(128)
			.regex(discoveryValue)
			.openapi({
				description:
					"Exact case-sensitive telemetry label. Encode a literal plus as %2B. Never supply credentials.",
				example: "batch+A",
			}),
		"filter[time.from]": bound.openapi({ example: "2026-02-01T00:00:00Z" }),
		"filter[time.to]": bound.openapi({ example: "2026-02-01T01:00:00Z" }),
	})
	.refine((query) => {
		const span =
			Date.parse(traceUTC(query["filter[time.to]"])) -
			Date.parse(traceUTC(query["filter[time.from]"]));
		return span >= 0 && span <= 7 * 86_400_000;
	});

export const SessionUsage = z
	.strictObject({
		schema_version: z.literal(1),
		source: z.literal("trace_derived"),
		scope: z.literal("retained_session_window"),
		attribution_policy_version: z.literal(1),
		read_started_at: z.string().datetime().openapi({
			description:
				"UTC API query start, not a snapshot or ingestion watermark.",
		}),
		status: z.enum(["available", "no_measurement"]),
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
	})
	.refine((usage) => {
		const {
			observations,
			excluded,
			unproven,
			unknown,
			eligible,
			ambiguous,
			contributing,
		} = usage;
		return (
			observations === excluded + unproven + unknown + eligible &&
			contributing + ambiguous <= eligible &&
			(usage.status === "available") === contributing > 0 &&
			contributing <=
				tokenFields.reduce((sum, key) => sum + usage[key].contributing, 0) &&
			tokenFields.every((key) => {
				const field = usage[key];
				return (
					field.eligible === eligible &&
					field.ambiguous === ambiguous &&
					field.contributing <= contributing &&
					(field.reported_sum !== null) === field.contributing > 0 &&
					eligible ===
						ambiguous +
							field.absent +
							field.invalid +
							field.duplicate +
							field.conflict +
							field.contributing
				);
			})
		);
	})
	.openapi("SessionUsage", {
		description:
			"Matching, attested canonical Observations only. Available means at least one independent report contributes, including explicit zero. No measurement means a completed scan without contributors. Historical or unattributed rows cannot be assigned. No inferred totals, completeness or billing claim.",
	});

const absent = {
	eligible: 1,
	contributing: 0,
	absent: 1,
	invalid: 0,
	duplicate: 0,
	conflict: 0,
	ambiguous: 0,
	reported_sum: null,
};
export const sessionUsageExample: z.infer<typeof SessionUsage> = {
	schema_version: 1,
	source: "trace_derived",
	scope: "retained_session_window",
	attribution_policy_version: 1,
	read_started_at: "2026-02-01T01:01:00.000Z",
	status: "available",
	observations: 1,
	excluded: 0,
	unproven: 0,
	unknown: 0,
	eligible: 1,
	ambiguous: 0,
	contributing: 1,
	input_tokens: { ...absent, reported_sum: "0", absent: 0, contributing: 1 },
	output_tokens: absent,
	cache_read_input_tokens: absent,
	cache_write_input_tokens: absent,
	reasoning_tokens: absent,
	total_tokens: absent,
};

function unavailable(code: ErrorCode, reason: string, message: string) {
	const schema = z.strictObject({
		code: z.literal(code),
		message: ErrorEnvelope.shape.message,
		details: z.strictObject({
			status: z.literal("unavailable"),
			reason: z.literal(reason),
		}),
	});
	const body = schema.parse({
		code,
		message,
		details: { status: "unavailable", reason },
	});
	return {
		body,
		response: {
			description: message,
			content: { "application/json": { schema, example: body } },
		},
	};
}
export const failures = {
	budget_exceeded: unavailable(
		"PAYLOAD_TOO_LARGE",
		"budget_exceeded",
		"Session usage budget exceeded; narrow the time window",
	),
	resource_exhausted: unavailable(
		"SERVICE_UNAVAILABLE",
		"resource_exhausted",
		"Session usage temporarily unavailable",
	),
	deadline_exceeded: unavailable(
		"GATEWAY_TIMEOUT",
		"deadline_exceeded",
		"Session usage deadline exceeded",
	),
};
