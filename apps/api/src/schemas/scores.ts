import { z } from "@hono/zod-openapi";
import { SpanId, TraceId } from "./otlp.js";

const Identifier = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const ScoreProject = z.strictObject({
	project_id: z.string().uuid().toLowerCase(),
});
export const ScoreHeader = z.object({
	"idempotency-key": z
		.string()
		.min(1)
		.max(128)
		.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
});

const ScoreTarget = z
	.discriminatedUnion("type", [
		z.strictObject({ type: z.literal("trace"), trace_id: TraceId }),
		z.strictObject({
			type: z.literal("observation"),
			trace_id: TraceId,
			observation_id: SpanId,
		}),
	])
	.openapi("ScoreTarget");

const ScoreValue = z
	.discriminatedUnion("type", [
		z.strictObject({ type: z.literal("numeric"), value: z.number().finite() }),
		z.strictObject({ type: z.literal("boolean"), value: z.boolean() }),
		z.strictObject({ type: z.literal("categorical"), value: Identifier }),
	])
	.openapi("ScoreValue");

export const ScoreCreate = ScoreProject.extend({
	target: ScoreTarget,
	name: Identifier,
	value: ScoreValue,
	evaluator: z.strictObject({ name: Identifier, version: Identifier }),
}).openapi("ScoreCreate");
export type ScoreCreate = z.infer<typeof ScoreCreate>;

export const Score = z
	.strictObject({
		...ScoreCreate.shape,
		id: z.string().uuid(),
		writer_id: z.string().uuid(),
		source: z.literal("api"),
		created_at: z.string().datetime(),
	})
	.openapi("Score");
export type Score = z.infer<typeof Score>;

const Cursor = z
	.string()
	.length(80)
	.regex(
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/,
	);
export const ScoreListQuery = ScoreProject.extend({
	trace_id: TraceId.optional(),
	target_type: z.enum(["trace", "observation"]).optional(),
	observation_id: SpanId.optional(),
	name: Identifier.optional(),
	evaluator: Identifier.optional(),
	evaluator_version: Identifier.optional(),
	cursor: Cursor.optional(),
	limit: z
		.string()
		.regex(/^(?:[1-9][0-9]?|100)$/)
		.optional()
		.openapi({ description: "Page size, 1–100 (default 50)" }),
}).refine(
	(q) => !q.observation_id || (q.trace_id && q.target_type !== "trace"),
);
export type ScoreListQuery = z.infer<typeof ScoreListQuery>;
export const ScoreList = z
	.object({ items: z.array(Score).max(100), next_cursor: Cursor.nullable() })
	.openapi("ScoreList");

export const ScorePresenceQuery = ScoreProject.extend({
	trace_id: TraceId,
	observation_ids: z
		.string()
		.max(1699)
		.regex(/^[0-9a-f]{16}(?:,[0-9a-f]{16}){0,99}$/)
		.refine((value) => {
			const ids = value.split(",", 101);
			return new Set(ids).size === ids.length;
		})
		.optional()
		.openapi({
			description:
				"Up to 100 distinct comma-separated span IDs. Omit for just the Trace.",
		}),
});
export const ScorePresence = z
	.strictObject({
		trace_has_scores: z.boolean(),
		observation_ids: z.array(SpanId).max(100),
	})
	.openapi("ScorePresence");
export type ScorePresence = z.infer<typeof ScorePresence>;
