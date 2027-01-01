import { z } from "@hono/zod-openapi";
import {
	count,
	coverage,
	externalManifest,
	externalPage,
	label,
	trial,
	uuid,
} from "./external-evaluation-runs.js";

export const selector = z
	.object({ run_id: uuid, arm: label })
	.strict()
	.openapi("ExternalArmSelector");
const version = z.literal("comparison.v1");
const selection = {
	version,
	baseline: selector,
	candidates: z.array(selector).min(1).max(4),
	metric: label,
};
const page = {
	limit: z.number().int().min(1).max(20).optional(),
	cursor: externalPage.shape.cursor,
};
const target = z
	.object({
		...selector.shape,
		item_key: label,
		trial_index: trial.shape.trial_index,
		attempt_index: z.number().int().min(0).max(7).optional(),
	})
	.strict()
	.openapi("ExternalEvidenceTarget");
const singleMetricViews = [
	z
		.object({ ...selection, view: z.literal("summary") })
		.strict()
		.openapi("ExternalSummaryQuery"),
	z
		.object({ ...selection, view: z.literal("categories"), ...page })
		.strict()
		.openapi("ExternalCategoriesQuery"),
	z
		.object({
			...selection,
			view: z.literal("items"),
			...page,
			category: label.optional(),
		})
		.strict()
		.openapi("ExternalItemsQuery"),
	z
		.object({
			...selection,
			view: z.literal("trials"),
			...page,
			category: label.optional(),
			item_key: label.optional(),
		})
		.strict()
		.openapi("ExternalTrialsQuery"),
	z
		.object({ ...selection, view: z.literal("evidence"), target })
		.strict()
		.openapi("ExternalEvidenceQuery"),
] as const;
type ArmSelector = z.infer<typeof selector>;
function distinctArms({
	baseline,
	candidates,
}: {
	baseline: ArmSelector;
	candidates: ArmSelector[];
}) {
	return (
		new Set([baseline, ...candidates].map((s) => `${s.run_id}:${s.arm}`))
			.size ===
		candidates.length + 1
	);
}
export const compareExternal = z
	.discriminatedUnion("view", singleMetricViews)
	.refine(distinctArms);
export type CompareExternal = z.infer<typeof compareExternal>;
export type GroupQuery = Extract<
	CompareExternal,
	{ view: "categories" | "items" | "trials" }
>;

const overviewQuery = z
	.object({
		version,
		view: z.literal("overview"),
		baseline: selector,
		candidates: z.array(selector).min(1).max(1),
	})
	.strict()
	.openapi("ExternalOverviewQuery");
export const compareExternalRequest = z
	.discriminatedUnion("view", [...singleMetricViews, overviewQuery])
	.refine(distinctArms)
	.openapi("CompareExternalRuns");
export type CompareExternalRequest = z.infer<typeof compareExternalRequest>;

export const summary = z
	.object({
		coverage,
		denominator: count,
		omitted: count,
		true_count: count.nullable(),
		rate: z.number().nullable(),
		mean: z.number().nullable(),
		median: z.number().nullable(),
		p25: z.number().nullable(),
		p75: z.number().nullable(),
		p90: z.number().nullable(),
		frequencies: z
			.array(z.object({ value: label, count }).strict())
			.max(32)
			.nullable(),
		distinct_items: count,
		descriptive_wilson_95: z
			.object({ lower: z.number(), upper: z.number() })
			.strict()
			.nullable(),
	})
	.strict()
	.openapi("ExternalMetricSummary");
const { items: _items, arms: _arms, ...pins } = externalManifest.shape;
const side = {
	...selector.shape,
	build: label,
	manifest: z.object(pins).strict().openapi("ExternalComparisonPins"),
	state: z.enum(["sealed_complete", "sealed_partial"]),
	reported_by_actor_id: uuid,
	sealed_by_actor_id: uuid,
	created_at: z.iso.datetime(),
	sealed_at: z.iso.datetime(),
	predecessor_id: uuid.nullable(),
	summary,
};
export const reason = z.enum([
	"runner",
	"scorer",
	"host",
	"model",
	"options",
	"corpus",
	"revision",
	"protocol",
	"definitions",
	"category",
	"matrix",
	"empty_arm",
	"missing_declaration",
	"partial",
	"no_pairs",
	"suite",
	"scenario",
	"runner_revision",
	"scorer_revision",
	"corpus_revision",
	"same_build",
	"metric_policy",
	"outcomes",
	"exclusions",
	"omitted_scores",
	"unordered",
	"missing_metric",
]);
export type ComparisonReason = z.infer<typeof reason>;
const comparison = z
	.object({
		compatibility: z.enum(["incompatible", "undeclared", "strict"]),
		reasons: z.array(reason),
		shared: count,
		baseline_only: count,
		candidate_only: count,
		both_supplied: count,
		paired: count,
		paired_baseline: z.number().nullable(),
		paired_candidate: z.number().nullable(),
		can_show_headline: z.boolean(),
		can_classify_changes: z.boolean(),
		can_show_interval: z.boolean(),
		can_show_ratio: z.boolean(),
		available_median_ratio: z.number().nullable(),
		ratio_unavailable: z
			.enum([
				"not_numeric",
				"not_comparable",
				"nonpositive_baseline",
				"out_of_range",
			])
			.nullable(),
		delta: z.number().nullable(),
		delta_unit: z.enum(["percentage_points", "metric_unit"]).nullable(),
		changes: z
			.object({ improved: count, regressed: count, unchanged: count })
			.strict()
			.nullable(),
	})
	.strict()
	.openapi("ExternalPairComparison");
const member = {
	category: label.nullable(),
	summary,
	cell: z
		.object({
			attempt_index: trial.shape.latest_attempt_index,
			outcome: trial.shape.attempts.element.shape.outcome.nullable(),
			value: z.union([z.boolean(), z.number(), label, z.null()]),
		})
		.strict()
		.nullable(),
};
const row = z
	.object({
		category: label.nullable(),
		item_key: label.nullable(),
		trial_index: trial.shape.trial_index.nullable(),
		baseline: z.object(member).strict(),
		candidates: z
			.array(
				z
					.object({
						...member,
						comparison,
						change: z.enum(["improved", "regressed", "unchanged"]).nullable(),
					})
					.strict(),
			)
			.min(1)
			.max(4),
	})
	.strict()
	.openapi("ExternalComparisonRow");
const evidence = z
	.object({ run_id: uuid, trial })
	.strict()
	.openapi("ExternalComparisonEvidence");
export const externalComparison = z
	.object({
		project_id: uuid,
		source: z.literal("client_reported"),
		version,
		metric: label,
		view: z.enum(["summary", "categories", "items", "trials", "evidence"]),
		rows: z.array(row).max(20),
		next_cursor: z.string().max(320).nullable(),
		evidence: z.union([evidence, z.null()]),
		baseline: z.object(side).strict().openapi("ExternalBaseline"),
		candidates: z
			.array(
				z
					.object({ ...side, comparison })
					.strict()
					.openapi("ExternalCandidate"),
			)
			.min(1)
			.max(4),
	})
	.strict()
	.openapi("ExternalComparison");
export type ExternalComparison = z.infer<typeof externalComparison>;

const armIdentity = z
	.object({ ...selector.shape, build: side.build, state: side.state })
	.strict()
	.openapi("ExternalComparisonArmIdentity");
const overviewMetric = z
	.object({
		metric: label,
		baseline: summary,
		candidate: summary,
		baseline_unit: label.nullable(),
		candidate_unit: label.nullable(),
		comparison,
	})
	.strict()
	.openapi("ExternalOverviewMetric");
export const externalOverview = z
	.object({
		project_id: uuid,
		source: z.literal("client_reported"),
		version,
		view: z.literal("overview"),
		baseline: armIdentity,
		candidate: armIdentity,
		metrics: z.array(overviewMetric).min(1).max(16),
	})
	.strict()
	.openapi("ExternalComparisonOverview");
export type ExternalComparisonOverview = z.infer<typeof externalOverview>;
export const externalComparisonResponse = z
	.union([externalComparison, externalOverview])
	.openapi("ExternalComparisonResponse");
