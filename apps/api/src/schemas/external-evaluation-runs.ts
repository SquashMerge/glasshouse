import { z } from "@hono/zod-openapi";

export const label = z
	.string()
	.max(48)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
	.refine(
		(value) =>
			!/(?:api[_-]?key|password|secret|credential|private[_-]?key|access[_-]?token|refresh[_-]?token|^(?:bearer|authorization|sk-|rk-|pk-|glpat-|hf_|gh[pous]_|gh_ing_|github_pat_|xox[baprs]-|akia|AIza|eyJ)|[a-f0-9]{32})/i.test(
				value,
			),
	)
	.openapi({
		description:
			"Opaque public label only; never send secrets, content or content digests.",
	});
export const uuid = z.string().uuid().toLowerCase();
export const externalScope = z.object({ project_id: uuid }).strict();
export const externalPage = externalScope.extend({
	limit: z
		.string()
		.regex(/^(?:[1-9]|1[0-9]|20)$/)
		.optional(),
	cursor: z
		.string()
		.max(320)
		.regex(/^[A-Za-z0-9_-]+$/)
		.optional(),
});
export const externalHeaders = z.object({
	"idempotency-key": label.openapi({
		param: { name: "idempotency-key", in: "header", required: true },
	}),
});
const numeric = z
	.number()
	.finite()
	.refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value));
const unit = label.optional();
const definition = z
	.discriminatedUnion("type", [
		z
			.object({
				name: label,
				type: z.literal("numeric"),
				unit,
				allowed_values: z.array(numeric).min(1).max(32).optional(),
			})
			.strict(),
		z.object({ name: label, type: z.literal("boolean") }).strict(),
		z
			.object({
				name: label,
				type: z.literal("categorical"),
				allowed_values: z.array(label).min(1).max(32),
			})
			.strict(),
	])
	.openapi("ExternalMetricDefinition");
const score = z
	.discriminatedUnion("type", [
		z
			.object({ name: label, type: z.literal("numeric"), value: numeric, unit })
			.strict(),
		z
			.object({ name: label, type: z.literal("boolean"), value: z.boolean() })
			.strict(),
		z
			.object({ name: label, type: z.literal("categorical"), value: label })
			.strict(),
	])
	.openapi("ExternalScore");
const pins = z
	.object({
		version: z.literal("external.v1"),
		runner: label,
		scorer: label,
		host: label,
		model: label,
		options: label,
		corpus: label,
		revision: label,
		protocol: label,
		arms: z
			.array(z.object({ arm: label, build: label }).strict())
			.min(1)
			.max(16),
	})
	.strict()
	.openapi("ExternalPins");
function distinct(values: readonly unknown[]) {
	return new Set(values).size === values.length;
}
const metricPolicy = z
	.object({
		name: label,
		version: label,
		role: z.enum(["quality", "performance", "usage", "cost"]),
		direction: z.enum(["higher", "lower", "unordered"]),
		aggregation: z.enum(["rate", "median", "frequencies"]),
	})
	.strict()
	.openapi("ExternalMetricPolicy");
const comparisonDeclaration = z
	.object({
		version: z.literal("paired.v1"),
		suite: label,
		scenario: label,
		runner_revision: label,
		scorer_revision: label,
		corpus_revision: label,
		treatment: z.literal("arm_build"),
		pairing: z.literal("item_trial"),
		denominator: z.literal("supplied_measured_trials"),
		metrics: z.array(metricPolicy).min(1).max(16),
	})
	.strict()
	.openapi("ExternalComparisonDeclaration");

function validDeclaration(
	definitions: z.infer<typeof definition>[],
	declaration: z.infer<typeof comparisonDeclaration>,
) {
	const policies = new Map(declaration.metrics.map((p) => [p.name, p]));
	return (
		policies.size === definitions.length &&
		policies.size === declaration.metrics.length &&
		definitions.every((d) => {
			const policy = policies.get(d.name);
			if (!policy) return false;
			if (d.type === "categorical")
				return (
					policy.aggregation === "frequencies" &&
					policy.direction === "unordered"
				);
			if (policy.direction === "unordered") return false;
			return d.type === "boolean"
				? policy.aggregation === "rate"
				: !!d.unit && policy.aggregation === "median";
		})
	);
}

// Spreading closed shapes keeps OpenAPI from generating mutually exclusive
// additionalProperties:false constraints in an allOf.
export const externalManifest = z
	.object({
		...pins.shape,
		items: z
			.array(z.object({ item_key: label, category: label }).strict())
			.min(1)
			.max(10000),
		definitions: z.array(definition).min(1).max(16),
		comparison: comparisonDeclaration.optional(),
	})
	.strict()
	.refine(
		(m) =>
			distinct(m.arms.map((a) => a.arm)) &&
			distinct(m.items.map((i) => i.item_key)) &&
			distinct(m.definitions.map((d) => d.name)) &&
			(!m.comparison || validDeclaration(m.definitions, m.comparison)) &&
			m.definitions.every(
				(d) =>
					!("allowed_values" in d) ||
					!d.allowed_values ||
					distinct(d.allowed_values),
			),
	)
	.openapi("ExternalManifest");
const cell = z
	.object({
		arm: label,
		item_key: label,
		trial_index: z.number().int().min(0).max(9999),
	})
	.strict()
	.openapi("ExternalCell");
export type Cell = z.infer<typeof cell>;
function cellKey(c: Cell) {
	return `${c.arm}:${c.item_key}:${c.trial_index}`;
}
export const createExternal = z
	.object({
		manifest: externalManifest,
		predecessor_id: uuid.optional(),
		cells: z.array(cell).min(1).max(10000),
	})
	.strict()
	.refine(({ manifest, cells }) => {
		const arms = new Set(manifest.arms.map((a) => a.arm));
		const items = new Set(manifest.items.map((item) => item.item_key));
		return (
			distinct(cells.map(cellKey)) &&
			cells.every((c) => arms.has(c.arm) && items.has(c.item_key))
		);
	})
	.openapi("CreateExternalRun");
const trace = z
	.object({
		trace_id: z.string().regex(/^(?!0{32}$)[a-f0-9]{32}$/),
		observation_id: z
			.string()
			.regex(/^(?!0{16}$)[a-f0-9]{16}$/)
			.optional(),
	})
	.strict()
	.openapi("ExternalTraceReference");
const index = z.number().int().min(0).max(7);
const attemptFields = {
	attempt_index: index,
	outcome: z.enum(["measured", "failed", "unavailable", "excluded"]),
	scores: z.array(score).max(16),
};
const attempt = z
	.object({ ...cell.shape, ...attemptFields, trace: trace.optional() })
	.strict()
	.refine(
		(a) =>
			(a.outcome === "measured") === a.scores.length > 0 &&
			distinct(a.scores.map((s) => s.name)),
	)
	.openapi("ExternalAttemptInput");
export const appendExternal = z
	.object({ attempts: z.array(attempt).min(1).max(100) })
	.strict()
	.openapi("AppendExternalAttempts");
export const sealExternal = z
	.object({ mode: z.enum(["partial", "complete"]) })
	.strict()
	.openapi("SealExternalRun");
export type CreateExternal = z.infer<typeof createExternal>;
export type Attempt = z.infer<typeof attempt>;
export type Page = z.infer<typeof externalPage>;
export type Seal = z.infer<typeof sealExternal>;
export function validScores(manifest: CreateExternal["manifest"], a: Attempt) {
	return a.scores.every((s) => {
		const d = manifest.definitions.find((def) => def.name === s.name);
		if (!d || d.type !== s.type) return false;
		if (d.type === "numeric" && s.type === "numeric")
			return (
				d.unit === s.unit &&
				(!d.allowed_values || d.allowed_values.includes(s.value))
			);
		if (d.type === "categorical" && s.type === "categorical")
			return d.allowed_values.includes(s.value);
		return d.type === "boolean";
	});
}
export const count = z.number().int().min(0).max(10000);
export const coverage = z
	.object({
		planned: count,
		observed: count,
		eligible: count,
		excluded: count,
		missing: count,
		failed: count,
		unavailable: count,
	})
	.strict()
	.openapi("ExternalCoverage");
const common = {
	id: uuid,
	project_id: uuid,
	reported_by_actor_id: uuid,
	source: z.literal("client_reported"),
	predecessor_id: uuid.nullable(),
	created_at: z.iso.datetime(),
	sealed_at: z.iso.datetime().nullable(),
	sealed_by_actor_id: uuid.nullable(),
	state: z.enum(["uploading", "sealed_complete", "sealed_partial"]),
	coverage,
};
export const externalRun = z
	.object({ ...common, manifest: externalManifest })
	.strict()
	.openapi("ExternalRun");
const summary = z
	.object({ ...common, manifest: pins })
	.strict()
	.openapi("ExternalRunSummary");
const next_cursor = z.string().max(320).nullable();
export const externalRuns = z
	.object({ items: z.array(summary).max(20), next_cursor })
	.strict()
	.openapi("ExternalRunPage");
const storedAttempt = z
	.object({
		...cell.shape,
		...attemptFields,
		id: uuid,
		batch_id: uuid,
		received_at: z.iso.datetime(),
		reported_by_actor_id: uuid,
		trace: z.union([trace, z.null()]),
	})
	.strict()
	.openapi("ExternalAttempt");
export const trial = z
	.object({
		...cell.shape,
		category: label,
		latest_attempt_index: index.nullable(),
		attempts: z.array(storedAttempt).max(8),
	})
	.strict()
	.openapi("ExternalTrial");
export const externalTrials = z
	.object({
		run_id: uuid,
		project_id: uuid,
		state: common.state,
		coverage,
		items: z.array(trial).max(20),
		next_cursor,
	})
	.strict()
	.openapi("ExternalTrialPage");
export const externalReceipt = z
	.object({ run: externalRun, replayed: z.boolean() })
	.strict()
	.openapi("ExternalRunReceipt");
export const externalBatchReceipt = z
	.object({
		...externalReceipt.shape,
		batch_id: uuid,
		attempt_ids: z.array(uuid).min(1).max(100),
	})
	.strict()
	.openapi("ExternalBatchReceipt");
