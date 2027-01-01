import { expect, test } from "bun:test";
import {
	type Arm,
	projectComparison,
} from "../../src/lib/external-comparison.js";
import {
	appendExternal,
	externalManifest,
} from "../../src/schemas/external-evaluation-runs.js";

const metric = "score";
const instant = "2026-01-01T00:00:00Z";
function projection(left: number[], right: number[]) {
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
		arms: [
			{ arm: "baseline", build: "a" },
			{ arm: "candidate", build: "b" },
		],
		definitions: [{ name: metric, type: "numeric", unit: "points" }],
		items: left.map((_, i) => ({
			item_key: `case-${i}`,
			category: "synthetic",
		})),
		comparison: {
			version: "paired.v1",
			suite: "suite",
			scenario: "scenario",
			runner_revision: "v1",
			scorer_revision: "v1",
			corpus_revision: "v1",
			treatment: "arm_build",
			pairing: "item_trial",
			denominator: "supplied_measured_trials",
			metrics: [
				{
					name: metric,
					version: "v1",
					role: "quality",
					direction: "higher",
					aggregation: "median",
				},
			],
		},
	});
	function arm(index: number, values: number[]): Arm {
		const selection = manifest.arms[index]!;
		const { attempts } = appendExternal.parse({
			attempts: values.map((value, i) => ({
				arm: selection.arm,
				item_key: `case-${i}`,
				trial_index: 0,
				attempt_index: 0,
				outcome: "measured",
				scores: [{ name: metric, type: "numeric", unit: "points", value }],
			})),
		});
		return {
			...selection,
			manifest,
			run_id: "11111111-1111-4111-8111-111111111111",
			state: "sealed_complete",
			reported_by_actor_id: "fixture",
			sealed_by_actor_id: "fixture",
			created_at: instant,
			sealed_at: instant,
			predecessor_id: null,
			cells: attempts.map((attempt) => ({
				item_key: attempt.item_key,
				trial_index: attempt.trial_index,
				category: "synthetic",
				attempt_index: attempt.attempt_index,
				outcome: attempt.outcome,
				value: attempt.scores[0]!.value,
			})),
		};
	}
	const result = projectComparison(arm(0, left), [arm(1, right)], metric);
	return {
		baseline: result.baseline.summary,
		candidate: result.candidates[0]!.comparison,
	};
}

test("signed safe-integer endpoints do not reverse the paired median delta", () => {
	const { baseline, candidate } = projection(
		[-5_000_000_000_000_000, 5_000_000_000_000_001],
		[0.25, 0.25],
	);
	expect(baseline.median).toBe(0.5);
	expect(candidate).toMatchObject({
		compatibility: "strict",
		can_show_headline: true,
		paired_baseline: 0.5,
		paired_candidate: 0.25,
		delta: -0.25,
		can_show_ratio: true,
		available_median_ratio: 0.5,
	});
});

test("paired numeric delta is the median difference within trials, not the difference of arm medians", () => {
	const { candidate } = projection(
		[0.2, 0.3, 0.4, 1, 1.1, 1.2],
		[1.3, 0.29, 0.39, 0.99, 1.09, 1.19],
	);
	expect(candidate.paired_baseline).toBe(0.7);
	expect(candidate.paired_candidate).toBe(1.04);
	expect(candidate.paired).toBe(6);
	expect(candidate.changes).toEqual({
		improved: 1,
		regressed: 5,
		unchanged: 0,
	});
	expect(candidate.delta).toBeCloseTo(-0.01, 14);
});

test("an even median averages the two central differences without intermediate rounding", () => {
	const { candidate } = projection([1, 0], [0.25, 0.5]);
	expect(candidate.delta).toBe(-0.125);
	const tiny = Number.MIN_VALUE;
	expect(projection([tiny, 0], [0, 3 * tiny]).candidate.delta).toBe(tiny);
});

test("an odd median uses the central paired difference", () => {
	const { candidate } = projection([1, 2, 9], [20, 1, 7]);
	expect(candidate.delta).toBe(-1);
});

test("a large signed cancellation retains a small contribution to the mean", () => {
	const { baseline } = projection(
		[-5_000_000_000_000_000, 0.25, 5_000_000_000_000_000],
		[0, 0, 0],
	);
	expect(baseline.mean).toBe(1 / 12);
});

test("p90 preserves the sign of near-cancelling weighted scores", () => {
	const { baseline } = projection(
		[-9_000_000_000_000_001, 1_000_000_000_000_000],
		[0, 0],
	);
	expect(baseline.p90).toBe(-0.1);
	const { baseline: positive } = projection(
		[-8_999_999_999_999_999, 1_000_000_000_000_000],
		[0, 0],
	);
	expect(positive.p90).toBe(0.1);
});

test("linear percentiles round subnormal half steps to even", () => {
	const tiny = Number.MIN_VALUE;
	const { baseline: a } = projection([0, tiny], [0, 0]);
	expect([a.p25, a.median, a.p75, a.p90]).toEqual([0, 0, tiny, tiny]);
	const { baseline: b } = projection([tiny, 2 * tiny], [0, 0]);
	expect([b.p25, b.median, b.p75, b.p90]).toEqual([
		tiny,
		2 * tiny,
		2 * tiny,
		2 * tiny,
	]);
});

test("a ratio outside the representable range is not a measured zero", () => {
	const { candidate: tiny } = projection(
		[Number.MAX_SAFE_INTEGER],
		[Number.MIN_VALUE],
	);
	expect(tiny).toMatchObject({
		can_show_ratio: false,
		ratio_unavailable: "out_of_range",
		available_median_ratio: null,
	});
	const { candidate: zero } = projection([Number.MAX_SAFE_INTEGER], [0]);
	expect(zero).toMatchObject({
		can_show_ratio: true,
		ratio_unavailable: null,
		available_median_ratio: 0,
	});
	const { candidate: huge } = projection(
		[Number.MIN_VALUE],
		[Number.MAX_SAFE_INTEGER],
	);
	expect(huge).toMatchObject({
		can_show_ratio: false,
		ratio_unavailable: "out_of_range",
		available_median_ratio: null,
	});
});
