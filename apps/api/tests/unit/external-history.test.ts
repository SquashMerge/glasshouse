import { expect, test } from "bun:test";
import {
	type Arm,
	armCompatibility,
	projectComparison,
} from "../../src/lib/external-comparison.js";
import { projectHistory } from "../../src/lib/external-history.js";
import {
	appendExternal,
	type Attempt,
	createExternal,
	externalManifest,
	validScores,
} from "../../src/schemas/external-evaluation-runs.js";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const actor = "33333333-3333-4333-8333-333333333333";
const instant = "2026-01-01T00:00:00.000Z";
const manifest = externalManifest.parse({
	version: "external.v1",
	runner: "runner",
	scorer: "scorer",
	host: "synthetic",
	model: "model",
	options: "fixed",
	corpus: "corpus",
	revision: "v1",
	protocol: "v1",
	arms: [{ arm: "tested", build: "build-1" }],
	items: [{ item_key: "case-1", category: "core" }],
	definitions: [
		{ name: "exact", type: "boolean" },
		{ name: "score", type: "numeric", unit: "points" },
		{ name: "kind", type: "categorical", allowed_values: ["red", "blue"] },
	],
	comparison: {
		version: "paired.v1",
		suite: "suite",
		scenario: "scenario",
		runner_revision: "r1",
		scorer_revision: "s1",
		corpus_revision: "c1",
		treatment: "arm_build",
		pairing: "item_trial",
		denominator: "supplied_measured_trials",
		metrics: [
			{
				name: "exact",
				version: "v1",
				role: "quality",
				direction: "higher",
				aggregation: "rate",
			},
			{
				name: "score",
				version: "v1",
				role: "quality",
				direction: "higher",
				aggregation: "median",
			},
			{
				name: "kind",
				version: "v1",
				role: "quality",
				direction: "unordered",
				aggregation: "frequencies",
			},
		],
	},
});

const no = { name: "exact", type: "boolean", value: false } as const;
type Sample =
	Attempt["scores"][number] | Exclude<Attempt["outcome"], "measured"> | null;

function arm(
	run_id: string,
	samples: Sample[] = [no],
	pins: Partial<Arm["manifest"]> = {},
	metric = "exact",
): Arm {
	const plan = { ...manifest, ...pins };
	const selected = plan.arms[0]!;
	const item = plan.items[0]!;
	const { cells } = createExternal.parse({
		manifest: plan,
		cells: samples.map((_, i) => ({
			arm: selected.arm,
			item_key: item.item_key,
			trial_index: i,
		})),
	});
	return {
		...selected,
		run_id,
		manifest: plan,
		state: samples.includes(null) ? "sealed_partial" : "sealed_complete",
		reported_by_actor_id: actor,
		sealed_by_actor_id: actor,
		created_at: instant,
		sealed_at: instant,
		predecessor_id: null,
		cells: cells.map((cell, i) => {
			const coordinate = { ...item, trial_index: cell.trial_index };
			const sample = samples[i] ?? null;
			if (sample === null)
				return {
					...coordinate,
					attempt_index: null,
					outcome: null,
					value: null,
				};
			const attempt = appendExternal.parse({
				attempts: [
					{
						...cell,
						attempt_index: 0,
						outcome: typeof sample === "string" ? sample : "measured",
						scores: typeof sample === "string" ? [] : [sample],
					},
				],
			}).attempts[0]!;
			expect(validScores(plan, attempt)).toBe(true);
			return {
				...coordinate,
				attempt_index: attempt.attempt_index,
				outcome: attempt.outcome,
				value: attempt.scores.find((s) => s.name === metric)?.value ?? null,
			};
		}),
	};
}

test("advisory history admits a distinct run of the same build without changing comparison", () => {
	const base = arm(first);
	const repeat = arm(second);
	const pair = projectComparison(base, [repeat], "exact").candidates[0]!;
	expect(pair.comparison).toMatchObject({
		compatibility: "incompatible",
		reasons: ["same_build"],
		paired: 0,
		delta: null,
	});
	const context = armCompatibility(base, repeat, "exact", "any_build");
	expect(context.reasons).toEqual([]);
	expect(context.compatibility).toBe("strict");
	const { baseline, points } = projectHistory(base, [repeat], "exact");
	expect(baseline).toEqual({
		run_id: first,
		arm: "tested",
		build: "build-1",
		sealed_at: instant,
		state: "sealed_complete",
		compatibility: "compatible",
		reasons: [],
		coverage: {
			planned: 1,
			observed: 1,
			eligible: 1,
			excluded: 0,
			failed: 0,
			unavailable: 0,
			missing: 0,
		},
		denominator: 1,
		omitted: 0,
		distinct_items: 1,
		summary: {
			true_count: 0,
			rate: 0,
			mean: null,
			median: null,
			p25: null,
			p75: null,
			p90: null,
			descriptive_wilson_95: expect.any(Object),
		},
	});
	expect(points).toEqual([{ ...baseline, run_id: second }]);
});

const declaration = manifest.comparison!;
const changedPolicy = {
	...declaration,
	metrics: declaration.metrics.map((p) =>
		p.name === "score" ? { ...p, version: "v2" } : p,
	),
};
const yes = { ...no, value: true };
const score = (value: number) =>
	({ name: "score", type: "numeric", unit: "points", value }) as const;
const otherBuild = { arms: [{ arm: "tested", build: "build-2" }] };

test("comparison keeps same_build between declaration pins and policy, before coverage reasons", () => {
	const base = arm(first, [no, no, no, no, no]);
	const candidate = arm(second, [yes, score(0), "failed", "excluded", null], {
		scorer: "different",
		protocol: "different",
		comparison: { ...changedPolicy, scorer_revision: "s2" },
		items: [{ item_key: "case-1", category: "changed" }],
	});
	const pair = projectComparison(base, [candidate], "exact").candidates[0]!;
	expect(pair.comparison.reasons).toEqual([
		"scorer",
		"protocol",
		"scorer_revision",
		"same_build",
		"metric_policy",
		"category",
		"partial",
		"exclusions",
		"outcomes",
		"omitted_scores",
	]);
	expect(projectHistory(base, [candidate], "exact").points[0]).toMatchObject({
		compatibility: "incompatible",
		reasons: [
			"scorer",
			"protocol",
			"scorer_revision",
			"metric_policy",
			"category",
			"partial",
		],
		summary: null,
	});
});

test("comparison keeps repeated trials in the denominator but not independent intervals", () => {
	const base = arm(first, [no, yes]);
	const candidate = arm(second, [yes, yes], otherBuild);
	const result = projectComparison(base, [candidate], "exact");
	expect(result.baseline.summary).toMatchObject({
		denominator: 2,
		distinct_items: 1,
		rate: 0.5,
		descriptive_wilson_95: null,
	});
	expect(result.candidates[0]!.comparison).toMatchObject({
		compatibility: "strict",
		reasons: [],
		paired: 2,
		delta: 50,
		delta_unit: "percentage_points",
		can_show_interval: false,
	});
	expect(projectHistory(base, [candidate], "exact").points[0]).toMatchObject({
		build: "build-2",
		denominator: 2,
		distinct_items: 1,
		summary: { rate: 1, descriptive_wilson_95: null },
	});
});

test("advisory history checks each non-treatment pin independently", () => {
	const base = arm(first);
	function mismatch(pins: Partial<Arm["manifest"]>, reason: string) {
		const candidate = arm(second, [yes], pins);
		expect(projectHistory(base, [candidate], "exact").points[0]).toMatchObject({
			compatibility: "incompatible",
			reasons: [reason],
			summary: null,
		});
	}
	for (const pin of [
		"runner",
		"scorer",
		"host",
		"model",
		"options",
		"corpus",
		"revision",
		"protocol",
	])
		mismatch({ [pin]: "changed" }, pin);
	for (const pin of [
		"suite",
		"scenario",
		"runner_revision",
		"scorer_revision",
		"corpus_revision",
	])
		mismatch({ comparison: { ...declaration, [pin]: "changed" } }, pin);
	mismatch({ comparison: changedPolicy }, "metric_policy");
	for (const change of [{ unit: "ms" }, { allowed_values: [0, 1] }]) {
		const definitions = manifest.definitions.map((d) =>
			d.type === "numeric" ? { ...d, ...change } : d,
		);
		mismatch({ definitions }, "definitions");
	}
	mismatch({ items: [{ item_key: "case-1", category: "other" }] }, "category");
	mismatch({ items: [{ item_key: "case-2", category: "core" }] }, "matrix");
});

test("advisory history compares explicit trial coordinates, not counts or array positions", () => {
	const base = arm(first, [no, yes]);
	const shifted = arm(second, [no, yes]);
	shifted.cells[1]!.trial_index = 2;
	const normalized = arm("44444444-4444-4444-8444-444444444444", [no, yes], {
		definitions: manifest.definitions
			.toReversed()
			.map((d) =>
				d.type === "categorical"
					? { ...d, allowed_values: d.allowed_values.toReversed() }
					: d,
			),
		comparison: { ...declaration, metrics: declaration.metrics.toReversed() },
	});
	normalized.cells.reverse();
	const emptyArm = { arm: "unused", build: "build-1" };
	const run = arm("55555555-5555-4555-8555-555555555555", [no], {
		arms: [...manifest.arms, emptyArm],
	});
	const empty = { ...run, ...emptyArm, cells: [] };
	const candidates = [shifted, normalized, empty];
	const { points } = projectHistory(base, candidates, "exact");
	expect(points.map((p) => p.run_id)).toEqual([
		second,
		normalized.run_id,
		empty.run_id,
	]);
	expect(points[0]).toMatchObject({ reasons: ["matrix"], summary: null });
	expect(points[1]).toMatchObject({ reasons: [], summary: { rate: 0.5 } });
	expect(points[2]).toMatchObject({
		reasons: ["empty_arm", "matrix"],
		summary: null,
	});
	const selection = projectHistory(empty, [], "exact");
	expect(selection.baseline.reasons).toEqual(["empty_arm"]);
	expect(selection.baseline.summary).toBeNull();
	expect(selection.points).toEqual([]);
});

test("advisory history never promotes undeclared or missing metrics to comparable values", () => {
	const base = arm(first);
	const undeclared = arm(second, [yes], { comparison: undefined });
	for (const [a, b] of [
		[base, undeclared],
		[undeclared, base],
	] as const) {
		expect(projectHistory(a, [b], "exact").points[0]).toMatchObject({
			compatibility: "undeclared",
			reasons: ["missing_declaration"],
			summary: null,
		});
	}
	const missing = arm(second, [score(0)], {
		definitions: manifest.definitions.slice(1),
		comparison: { ...declaration, metrics: declaration.metrics.slice(1) },
	});
	expect(projectHistory(base, [missing], "exact").points[0]).toMatchObject({
		compatibility: "incompatible",
		reasons: ["definitions", "missing_metric", "metric_policy"],
		summary: null,
	});
	const reversed = projectHistory(missing, [base], "exact");
	expect(reversed.baseline.reasons).toEqual(["missing_metric"]);
	expect(reversed.baseline.summary).toBeNull();
	expect(reversed.points[0]!.summary).toBeNull();
});

test("advisory history distinguishes measured false, omitted, unattempted and ineligible outcomes", () => {
	const base = arm(first, [yes, yes, yes, yes, yes, yes]);
	const sparse = arm(second, [
		no,
		score(0),
		null,
		"failed",
		"unavailable",
		"excluded",
	]);
	expect(projectHistory(base, [sparse], "exact").points[0]).toMatchObject({
		state: "sealed_partial",
		compatibility: "compatible",
		reasons: ["partial"],
		coverage: {
			planned: 6,
			observed: 5,
			eligible: 2,
			missing: 1,
			failed: 1,
			unavailable: 1,
			excluded: 1,
		},
		omitted: 1,
		denominator: 1,
		summary: { true_count: 0, rate: 0, descriptive_wilson_95: null },
	});
	const excluded = arm(second, ["excluded"]);
	const result = projectHistory(arm(first), [excluded], "exact");
	expect(result.points[0]).toMatchObject({
		state: "sealed_complete",
		coverage: { excluded: 1 },
		denominator: 0,
		omitted: 0,
		summary: { rate: null, descriptive_wilson_95: null },
	});
});

test("advisory history uses comparison statistics for signed scores, zero and missing values", () => {
	const signed = [score(-5_000_000_000_000_000), score(5_000_000_000_000_001)];
	const base = arm(first, signed, {}, "score");
	const candidate = arm(second, [score(0), no], otherBuild, "score");
	const { baseline, points } = projectHistory(base, [candidate], "score");
	expect(baseline.summary?.median).toBe(0.5);
	expect(points[0]).toMatchObject({
		denominator: 1,
		omitted: 1,
		summary: { median: 0, mean: 0, rate: null },
	});
	const absent = arm(second, [no, "unavailable"], {}, "score");
	expect(projectHistory(base, [absent], "score").points[0]).toMatchObject({
		denominator: 0,
		omitted: 1,
		coverage: { unavailable: 1 },
		summary: { median: null, mean: null },
	});
});

test("advisory history keeps categorical coverage without emitting score strings", () => {
	const value = { name: "kind", type: "categorical", value: "blue" } as const;
	const base = arm(first, [value], {}, "kind");
	const repeat = arm(second, [value], {}, "kind");
	const result = projectHistory(base, [repeat], "kind");
	expect(result.points[0]!.denominator).toBe(1);
	expect(JSON.stringify(result)).not.toContain("blue");
});

test("advisory history identifies observations by run and arm, not by build", () => {
	const sibling = { arm: "repeat", build: "build-1" };
	const base = arm(first, [no], { arms: [...manifest.arms, sibling] });
	const repeat = { ...base, ...sibling };
	const result = projectHistory(base, [repeat], "exact");
	expect(result.points[0]).toMatchObject({
		run_id: first,
		arm: "repeat",
		compatibility: "compatible",
	});
	expect(() => projectHistory(base, [{ ...base }], "exact")).toThrow(
		RangeError,
	);
	const duplicates = [repeat, { ...repeat }];
	expect(() => projectHistory(base, duplicates, "exact")).toThrow(RangeError);
});
