import { z } from "@hono/zod-openapi";
import { reason, selector, summary } from "./external-comparison.js";
import {
	count,
	coverage,
	externalManifest,
	externalPage,
	label,
	uuid,
} from "./external-evaluation-runs.js";

const version = z.literal("history.v1");
const limit = z.number().int().min(1).max(4);
const cursor = externalPage.shape.cursor;
export const historyQuery = z
	.object({
		version,
		baseline: selector,
		metric: label,
		candidate_arm: label,
		build: label.optional(),
		limit: limit.optional(),
		cursor,
	})
	.strict()
	.openapi("ExternalHistoryQuery");
export type HistoryQuery = z.infer<typeof historyQuery>;

const policy = externalManifest.shape.comparison.unwrap().shape.metrics.element;
const stats = summary.pick({
	true_count: true,
	rate: true,
	mean: true,
	median: true,
	p25: true,
	p75: true,
	p90: true,
	descriptive_wilson_95: true,
});
const point = {
	...selector.shape,
	build: label,
	state: z.enum(["sealed_complete", "sealed_partial"]),
	sealed_at: z.iso.datetime(),
	coverage,
	denominator: count,
	omitted: count,
	distinct_items: count,
};
const compatible = z
	.object({
		...point,
		compatibility: z.literal("compatible"),
		reasons: z.array(z.literal("partial")).max(1),
		summary: z.object(stats.shape).strict().openapi("ExternalHistorySummary"),
	})
	.strict()
	.openapi("ExternalHistoryObservation");
const mismatch = reason.exclude([
	"suite",
	"scenario",
	"same_build",
	"missing_declaration",
	"no_pairs",
	"outcomes",
	"exclusions",
	"omitted_scores",
	"unordered",
]);
const incompatible = z
	.object({
		...point,
		compatibility: z.literal("incompatible"),
		reasons: z.array(mismatch).min(1).max(mismatch.options.length),
		summary: z.null(),
	})
	.strict()
	.openapi("ExternalHistoryMismatch");
export const externalHistory = z
	.object({
		version,
		project_id: uuid,
		source: z.literal("client_reported"),
		selector: z
			.object({
				suite: label,
				scenario: label,
				candidate_arm: label,
				build: label.nullable(),
				limit,
			})
			.strict(),
		metric: z
			.object({
				...policy.shape,
				type: z.enum(["boolean", "numeric", "categorical"]),
				unit: label.nullable(),
			})
			.strict(),
		baseline: compatible,
		points: z.array(z.union([compatible, incompatible])).max(4),
		scanned_seals: z.number().int().min(0).max(4),
		next_cursor: cursor.unwrap().nullable(),
	})
	.strict()
	.openapi("ExternalHistory");
export type ExternalHistory = z.infer<typeof externalHistory>;
