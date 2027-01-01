import type {
	ExternalAttempt,
	ExternalRunSummary,
	ExternalScore,
	ExternalTrial,
} from "./api";

export type Definition =
	| { name: string; type: "boolean" }
	| { name: string; type: "numeric"; unit?: string; allowed_values?: number[] }
	| { name: string; type: "categorical"; allowed_values: string[] };

function label(value: unknown) {
	return (
		typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(value)
	);
}
export function validDefinition(d: Definition) {
	if (!label(d?.name)) return false;
	if (d.type === "boolean") return true;
	if (d.type === "numeric" && d.unit !== undefined && !label(d.unit))
		return false;
	const values = d.allowed_values;
	if (values === undefined) return d.type === "numeric";
	return (
		Array.isArray(values) &&
		values.length > 0 &&
		values.length <= 32 &&
		new Set<unknown>(values).size === values.length &&
		(d.type === "categorical"
			? values.every(label)
			: d.type === "numeric" &&
				values.every(
					(n) =>
						Number.isFinite(n) &&
						(!Number.isInteger(n) || Number.isSafeInteger(n)),
				))
	);
}
export function validNextCursor(next: string | null, current?: string) {
	return (
		next === null ||
		(typeof next === "string" &&
			/^[A-Za-z0-9_-]{1,320}$/.test(next) &&
			next !== current)
	);
}
function attemptIndex(value: number) {
	return Number.isInteger(value) && value >= 0 && value <= 7;
}
export type Arm = { run_id: string; arm: string };
export type Selection = {
	version: "comparison.v1";
	baseline: Arm;
	candidates: Arm[];
	metric: string;
};
export type OverviewRequest = Omit<Selection, "metric" | "candidates"> & {
	view: "overview";
	candidates: [Arm];
};
type OverviewArm = Pick<Side, "run_id" | "arm" | "build" | "state">;
export interface Overview {
	project_id: string;
	version: "comparison.v1";
	source: "client_reported";
	view: "overview";
	baseline: OverviewArm;
	candidate: OverviewArm;
	metrics: {
		metric: string;
		baseline: MetricSummary;
		candidate: MetricSummary;
		baseline_unit: string | null;
		candidate_unit: string | null;
		comparison: Pair;
	}[];
}
export type Target = Arm & {
	item_key: string;
	trial_index: number;
	attempt_index?: number;
};
export type Group =
	| { view: "categories" }
	| { view: "items"; category: string }
	| { view: "trials"; category: string; item_key: string };
export type View = Group | { view: "evidence"; target: Target };
export type ComparisonRequest = Selection &
	(
		| (Group & { limit: number; cursor?: string })
		| { view: "evidence"; target: Target }
		| { view: "summary" }
	);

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
export interface Member {
	category: string | null;
	summary: MetricSummary;
	cell: {
		attempt_index: number | null;
		outcome: ExternalAttempt["outcome"] | null;
		value: ExternalScore["value"] | null;
	} | null;
}
export interface ComparisonRow {
	category: string | null;
	item_key: string | null;
	trial_index: number | null;
	baseline: Member;
	candidates: (Member & {
		comparison: Pair;
		change: "improved" | "regressed" | "unchanged" | null;
	})[];
}
export interface Comparison {
	project_id: string;
	version: "comparison.v1";
	source: "client_reported";
	metric: string;
	view: ComparisonRequest["view"];
	rows: ComparisonRow[];
	next_cursor: string | null;
	evidence: { run_id: string; trial: ExternalTrial } | null;
	baseline: Side;
	candidates: (Side & { comparison: Pair })[];
}
export function sameArm(left: Arm, right: Arm) {
	return left.run_id === right.run_id && left.arm === right.arm;
}
function matchesView(
	{ rows, evidence, next_cursor }: Comparison,
	input: ComparisonRequest,
) {
	if (input.view === "evidence") {
		const { target } = input;
		if (
			rows.length ||
			next_cursor !== null ||
			!evidence ||
			evidence.run_id !== target.run_id ||
			![input.baseline, ...input.candidates].some((side) =>
				sameArm(side, target),
			)
		)
			return false;
		const { trial } = evidence;
		const matches = (
			cell: Pick<ExternalTrial, "arm" | "item_key" | "trial_index">,
		) =>
			cell.arm === target.arm &&
			cell.item_key === target.item_key &&
			cell.trial_index === target.trial_index;
		return (
			matches(trial) &&
			trial.attempts.length <= 8 &&
			(trial.attempts[0]?.attempt_index ?? null) ===
				trial.latest_attempt_index &&
			trial.attempts.every(
				(a, i) =>
					matches(a) &&
					attemptIndex(a.attempt_index) &&
					(!i || a.attempt_index < trial.attempts[i - 1]!.attempt_index),
			) &&
			(target.attempt_index === undefined ||
				trial.attempts.some((a) => a.attempt_index === target.attempt_index))
		);
	}
	if (evidence !== null) return false;
	if (input.view === "summary")
		return rows.length === 0 && next_cursor === null;
	if (rows.length > input.limit || !validNextCursor(next_cursor, input.cursor))
		return false;
	return rows.every((row) => {
		if (row.candidates.length !== input.candidates.length) return false;
		const members = [row.baseline, ...row.candidates];
		if (input.view === "categories")
			return (
				label(row.category) &&
				row.item_key === null &&
				row.trial_index === null &&
				members.some((m) => m.category === row.category) &&
				members.every(
					(m) =>
						m.cell === null &&
						(m.category === null || m.category === row.category),
				)
			);
		// A matching member admits the row, not just its own cell.
		if (
			!label(row.item_key) ||
			row.category !== null ||
			!members.some((m) => m.category === input.category)
		)
			return false;
		return input.view === "items"
			? row.trial_index === null && members.every((m) => m.cell === null)
			: row.item_key === input.item_key &&
					row.trial_index !== null &&
					row.trial_index >= 0 &&
					row.trial_index <= 9999 &&
					Number.isInteger(row.trial_index) &&
					members.every(({ category, cell }) =>
						cell === null
							? category === null
							: label(category) &&
								(cell.attempt_index === null
									? cell.outcome === null
									: attemptIndex(cell.attempt_index) && cell.outcome !== null),
					);
	});
}
export function matchesOverview(
	result: Overview,
	project: string,
	input: OverviewRequest,
	metrics: readonly string[],
) {
	return (
		result?.project_id === project &&
		result.source === "client_reported" &&
		result.version === input.version &&
		result.view === input.view &&
		[result.baseline, result.candidate].every(
			(side) =>
				side &&
				label(side.build) &&
				(side.state === "sealed_complete" || side.state === "sealed_partial"),
		) &&
		sameArm(result.baseline, input.baseline) &&
		sameArm(result.candidate, input.candidates[0]) &&
		Array.isArray(result.metrics) &&
		result.metrics.length === metrics.length &&
		result.metrics.every((row, i) => row?.metric === metrics[i])
	);
}
export function matchesSelection(
	result: Comparison,
	project: string,
	input: ComparisonRequest,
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
		) &&
		matchesView(result, input)
	);
}
