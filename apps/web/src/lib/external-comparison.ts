import type { ExternalRunSummary } from "./api";

export type Definition =
	| { name: string; type: "boolean" }
	| { name: string; type: "numeric"; unit?: string; allowed_values?: number[] }
	| { name: string; type: "categorical"; allowed_values: string[] };
export type Arm = { run_id: string; arm: string };
export type Selection = {
	version: "comparison.v1";
	baseline: Arm;
	candidates: Arm[];
	metric: string;
};
export interface MetricSummary {
	coverage: ExternalRunSummary["coverage"];
	denominator: number;
	omitted: number;
	true_count: number | null;
	rate: number | null;
	mean: number | null;
	median: number | null;
	p25: number | null;
	p75: number | null;
	p90: number | null;
	frequencies: { value: string; count: number }[] | null;
	distinct_items: number;
	descriptive_wilson_95: { lower: number; upper: number } | null;
}
export interface Pair {
	compatibility: "strict" | "undeclared" | "incompatible";
	reasons: string[];
	shared: number;
	baseline_only: number;
	candidate_only: number;
	both_supplied: number;
	paired: number;
	paired_baseline: number | null;
	paired_candidate: number | null;
	can_show_headline: boolean;
	can_classify_changes: boolean;
	can_show_ratio: boolean;
	can_show_interval: boolean;
	available_median_ratio: number | null;
	ratio_unavailable:
		| "not_numeric"
		| "not_comparable"
		| "nonpositive_baseline"
		| "out_of_range"
		| null;
	delta: number | null;
	delta_unit: "percentage_points" | "metric_unit" | null;
	changes: { improved: number; regressed: number; unchanged: number } | null;
}
export interface Side extends Arm {
	state: "sealed_complete" | "sealed_partial";
	build: string;
	manifest: Omit<ExternalRunSummary["manifest"], "arms"> & {
		definitions: Definition[];
		comparison?: {
			metrics: { name: string; direction: "higher" | "lower" | "unordered" }[];
		};
	};
	summary: MetricSummary;
}
export interface Comparison {
	project_id: string;
	version: "comparison.v1";
	source: "client_reported";
	metric: string;
	view: "summary";
	baseline: Side;
	candidates: (Side & { comparison: Pair })[];
}
export function sameArm(left: Arm, right: Arm) {
	return left.run_id === right.run_id && left.arm === right.arm;
}
export function matchesSelection(
	result: Comparison,
	project: string,
	input: Selection,
) {
	return (
		result.project_id === project &&
		result.source === "client_reported" &&
		result.version === input.version &&
		result.metric === input.metric &&
		sameArm(result.baseline, input.baseline) &&
		result.candidates.length === input.candidates.length &&
		result.candidates.every((s, i) => sameArm(s, input.candidates[i]!)) &&
		[result.baseline, ...result.candidates].every(
			(s) => s.state === "sealed_complete" || s.state === "sealed_partial",
		)
	);
}
