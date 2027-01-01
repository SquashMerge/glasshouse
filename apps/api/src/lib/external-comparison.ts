import type {
	ComparisonReason,
	ExternalComparison,
	GroupQuery,
} from "../schemas/external-comparison.js";
import type {
	Attempt,
	CreateExternal,
} from "../schemas/external-evaluation-runs.js";

type Manifest = CreateExternal["manifest"];
export type Observation = {
	item_key: string;
	trial_index: number;
	category: string;
	attempt_index: number | null;
	outcome: Attempt["outcome"] | null;
	value: Attempt["scores"][number]["value"] | null;
};
export type Arm = {
	run_id: string;
	arm: string;
	build: string;
	manifest: Manifest;
	state: "sealed_partial" | "sealed_complete";
	reported_by_actor_id: string;
	sealed_by_actor_id: string;
	created_at: string;
	sealed_at: string;
	predecessor_id: string | null;
	cells: Observation[];
};
function key(cell: Observation) {
	return `${cell.item_key}:${cell.trial_index}`;
}
type Summary = ExternalComparison["baseline"]["summary"];
type Pair = ExternalComparison["candidates"][number]["comparison"];

function byName(a: { name: string }, b: { name: string }) {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
function definitions(manifest: Manifest) {
	return JSON.stringify(
		manifest.definitions
			.slice()
			.sort(byName)
			.map((d) => [
				d.name,
				d.type,
				d.type === "numeric" ? d.unit : null,
				"allowed_values" in d ? d.allowed_values?.slice().sort() : null,
			]),
	);
}

const scoreBits = new DataView(new ArrayBuffer(8));
const leadingBit = 1n << 52n;

// Express the exact admitted binary64 score as a signed multiple of 2^-1074.
function scoreUnits(value: number) {
	scoreBits.setFloat64(0, value);
	const bits = scoreBits.getBigUint64(0);
	const exponent = (bits >> 52n) & 0x7ffn;
	const fraction = bits & (leadingBit - 1n);
	const units =
		exponent === 0n ? fraction : (leadingBit | fraction) << (exponent - 1n);
	return bits >> 63n ? -units : units;
}

function roundedScore(numerator: bigint, denominator: bigint) {
	if (numerator === 0n) return 0;
	const negative = numerator < 0n;
	const magnitude = negative ? -numerator : numerator;
	let exponent = magnitude.toString(2).length - denominator.toString(2).length;
	if (exponent > 52 && magnitude < denominator << BigInt(exponent)) exponent--;
	// Subnormals have one-unit spacing; normal values retain 53 significant bits.
	const shift = Math.max(0, exponent - 52);
	const divisor = denominator << BigInt(shift);
	let significand = magnitude / divisor;
	const twiceRemainder = 2n * (magnitude % divisor);
	if (
		twiceRemainder > divisor ||
		(twiceRemainder === divisor && (significand & 1n) === 1n)
	)
		significand++;
	const value = Number(significand) * 2 ** (shift - 1074);
	return negative && value !== 0 ? -value : value;
}

function quantile(sorted: number[], numerator: number, denominator: number) {
	if (!sorted.length) return null;
	const rank = (sorted.length - 1) * numerator;
	const low = Math.floor(rank / denominator);
	const weight = rank % denominator;
	const a = sorted[low]!;
	if (weight === 0 || a === sorted[low + 1]) return a;
	// Interpolate with exact rational weights, then round once. Only the two
	// adjacent scores enter the bounded calculation, never the whole sample.
	const b = sorted[low + 1]!;
	return roundedScore(
		scoreUnits(a) * BigInt(denominator - weight) +
			scoreUnits(b) * BigInt(weight),
		BigInt(denominator),
	);
}

function medianDifference(differences: bigint[]) {
	differences.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const middle = Math.floor(differences.length / 2);
	const upper = differences[middle]!;
	// Round once, after selecting (and for an even sample, averaging) exact differences.
	return differences.length % 2
		? roundedScore(upper, 1n)
		: roundedScore(differences[middle - 1]! + upper, 2n);
}

function mean(values: number[]) {
	if (!values.length) return null;
	// Neumaier summation preserves small contributions when large signed
	// scores cancel, including the case where the next value dominates.
	let sum = 0,
		correction = 0;
	for (const value of values) {
		const next = sum + value;
		correction +=
			Math.abs(sum) >= Math.abs(value)
				? sum - next + value
				: value - next + sum;
		sum = next;
	}
	return (sum + correction) / values.length;
}

function wilson(rate: number, n: number) {
	const z = 1.959963984540054;
	const center = rate + (z * z) / (2 * n);
	const radius = z * Math.sqrt((rate * (1 - rate) + (z * z) / (4 * n)) / n);
	const divisor = 1 + (z * z) / n;
	return {
		lower: Math.max(0, (center - radius) / divisor),
		upper: Math.min(1, (center + radius) / divisor),
	};
}

function summarize(arm: Arm, metric: string, wholeArm: boolean): Summary {
	const coverage = {
		planned: arm.cells.length,
		observed: 0,
		eligible: 0,
		excluded: 0,
		failed: 0,
		unavailable: 0,
		missing: 0,
	};
	const type = arm.manifest.definitions.find((d) => d.name === metric)?.type;
	const numbers: number[] = [];
	const frequencies = new Map<string, number>();
	const items = new Set<string>();
	let denominator = 0,
		successes = 0;
	for (const cell of arm.cells) {
		if (cell.outcome === null) {
			coverage.missing++;
			continue;
		}
		coverage.observed++;
		if (cell.outcome !== "measured") {
			coverage[cell.outcome]++;
			continue;
		}
		coverage.eligible++;
		if (cell.value === null) continue;
		denominator++;
		items.add(cell.item_key);
		if (cell.value === true) successes++;
		if (typeof cell.value === "number" && arm.manifest.comparison)
			numbers.push(cell.value);
		if (typeof cell.value === "string")
			frequencies.set(cell.value, (frequencies.get(cell.value) ?? 0) + 1);
	}
	numbers.sort((a, b) => a - b);
	const rate =
		type === "boolean" && denominator ? successes / denominator : null;
	const omitted = coverage.eligible - denominator;
	// Splitting clustered trials into rows does not make them independent samples.
	const intervalEligible =
		wholeArm &&
		arm.manifest.comparison &&
		arm.state === "sealed_complete" &&
		items.size === denominator &&
		!omitted &&
		!coverage.failed &&
		!coverage.unavailable;
	return {
		coverage,
		denominator,
		omitted,
		true_count: type === "boolean" ? successes : null,
		rate,
		mean: mean(numbers),
		median: quantile(numbers, 1, 2),
		p25: quantile(numbers, 1, 4),
		p75: quantile(numbers, 3, 4),
		p90: quantile(numbers, 9, 10),
		frequencies:
			type === "categorical"
				? [...frequencies.keys()]
						.sort()
						.map((value) => ({ value, count: frequencies.get(value)! }))
				: null,
		distinct_items: items.size,
		descriptive_wilson_95:
			rate !== null && intervalEligible ? wilson(rate, denominator) : null,
	};
}
export function summarizeArm(arm: Arm, metric: string) {
	return summarize(arm, metric, true);
}
function side({ cells, manifest, ...pins }: Arm, summary: Summary) {
	const { items, arms, ...selected } = manifest;
	return { ...pins, manifest: selected, summary };
}
export function armCompatibility(
	base: Arm,
	candidate: Arm,
	metric: string,
	treatment: "different_build" | "any_build",
): Pick<Pair, "compatibility" | "reasons"> {
	const reasons: ComparisonReason[] = [];
	for (const pin of [
		"runner",
		"scorer",
		"host",
		"model",
		"options",
		"corpus",
		"revision",
		"protocol",
	] as const) {
		if (base.manifest[pin] !== candidate.manifest[pin]) reasons.push(pin);
	}
	if (definitions(base.manifest) !== definitions(candidate.manifest))
		reasons.push("definitions");
	if (!candidate.manifest.definitions.some((d) => d.name === metric))
		reasons.push("missing_metric");
	const a = base.manifest.comparison,
		b = candidate.manifest.comparison;
	if (a && b) {
		for (const pin of [
			"suite",
			"scenario",
			"runner_revision",
			"scorer_revision",
			"corpus_revision",
		] as const) {
			if (a[pin] !== b[pin]) reasons.push(pin);
		}
		if (treatment === "different_build" && base.build === candidate.build)
			reasons.push("same_build");
		const policies = (m: typeof a) =>
			JSON.stringify(
				m.metrics
					.slice()
					.sort(byName)
					.map((p) => [p.name, p.version, p.role, p.direction, p.aggregation]),
			);
		if (policies(a) !== policies(b)) reasons.push("metric_policy");
	}
	const baseline = new Map(base.cells.map((c) => [key(c), c.category]));
	if (
		candidate.cells.some(
			(c) => baseline.has(key(c)) && baseline.get(key(c)) !== c.category,
		)
	)
		reasons.push("category");
	if (!base.cells.length || !candidate.cells.length) reasons.push("empty_arm");
	if (
		base.cells.length !== candidate.cells.length ||
		candidate.cells.some((c) => !baseline.has(key(c)))
	)
		reasons.push("matrix");
	const status = reasons.length
		? "incompatible"
		: a && b
			? "strict"
			: "undeclared";
	if (!a || !b) reasons.push("missing_declaration");
	if (base.state !== "sealed_complete" || candidate.state !== "sealed_complete")
		reasons.push("partial");
	return { compatibility: status, reasons };
}

function compare(
	base: Arm,
	candidate: Arm,
	metric: string,
	left: Summary,
	right: Summary,
	context = armCompatibility(base, candidate, metric, "different_build"),
): Pair {
	const reasons = [...context.reasons];
	const policy = base.manifest.comparison?.metrics.find(
		(p) => p.name === metric,
	);
	const binary = policy?.aggregation === "rate";
	const baseline = new Map(base.cells.map((c) => [key(c), c]));
	const matchedLeft: number[] = [],
		matchedRight: number[] = [];
	const differences: bigint[] = [];
	const changes = { improved: 0, unchanged: 0, regressed: 0 };
	let shared = 0,
		both_supplied = 0,
		exclusionsDiffer = false;
	for (const cell of candidate.cells) {
		const original = baseline.get(key(cell));
		if (!original) continue;
		shared++;
		if ((original.outcome === "excluded") !== (cell.outcome === "excluded"))
			exclusionsDiffer = true;
		if (
			original.outcome !== "measured" ||
			cell.outcome !== "measured" ||
			original.value === null ||
			cell.value === null
		)
			continue;
		both_supplied++;
		if (
			context.compatibility !== "strict" ||
			!policy ||
			policy.direction === "unordered"
		)
			continue;
		const x = Number(original.value),
			y = Number(cell.value);
		matchedLeft.push(x);
		matchedRight.push(y);
		if (!binary) differences.push(scoreUnits(y) - scoreUnits(x));
		if (x === y) changes.unchanged++;
		else if (y > x === (policy.direction === "higher")) changes.improved++;
		else changes.regressed++;
	}
	const paired = context.compatibility === "strict" ? both_supplied : 0;
	const aggregate = (values: number[]) =>
		!values.length
			? null
			: binary
				? values.reduce((a, b) => a + b, 0) / values.length
				: quantile(
						values.sort((a, b) => a - b),
						1,
						2,
					);
	const paired_baseline = aggregate(matchedLeft),
		paired_candidate = aggregate(matchedRight);
	if (exclusionsDiffer) reasons.push("exclusions");
	if ([left, right].some((s) => s.coverage.failed || s.coverage.unavailable))
		reasons.push("outcomes");
	if (left.omitted || right.omitted) reasons.push("omitted_scores");
	if (!both_supplied) reasons.push("no_pairs");
	if (policy?.direction === "unordered") reasons.push("unordered");
	const unique = [...new Set(reasons)];
	const headline =
		!unique.length && paired_baseline !== null && paired_candidate !== null;
	// An available-sample ratio is never a paired effect, even with equal sample sizes.
	let ratio_unavailable: Pair["ratio_unavailable"] = null;
	let medianRatio: number | null = null;
	if (
		base.manifest.definitions.find((d) => d.name === metric)?.type !== "numeric"
	)
		ratio_unavailable = "not_numeric";
	else if (
		unique.some((r) => r !== "omitted_scores") ||
		left.median === null ||
		right.median === null
	)
		ratio_unavailable = "not_comparable";
	else if (left.median <= 0) ratio_unavailable = "nonpositive_baseline";
	else {
		const ratio = right.median / left.median;
		if (!Number.isFinite(ratio) || (ratio === 0 && right.median !== 0))
			ratio_unavailable = "out_of_range";
		else medianRatio = ratio;
	}
	return {
		compatibility: context.compatibility,
		reasons: unique,
		shared,
		baseline_only: base.cells.length - shared,
		candidate_only: candidate.cells.length - shared,
		both_supplied,
		paired,
		paired_baseline,
		paired_candidate,
		can_show_headline: headline,
		can_classify_changes: headline,
		can_show_interval:
			headline && !!left.descriptive_wilson_95 && !!right.descriptive_wilson_95,
		can_show_ratio: !ratio_unavailable,
		ratio_unavailable,
		available_median_ratio: medianRatio,
		delta: headline
			? binary
				? (paired_candidate - paired_baseline) * 100
				: medianDifference(differences)
			: null,
		delta_unit: headline
			? binary
				? "percentage_points"
				: "metric_unit"
			: null,
		changes: headline ? changes : null,
	};
}
export function projectComparison(
	base: Arm,
	candidates: Arm[],
	metric: string,
) {
	const left = summarizeArm(base, metric);
	return {
		baseline: side(base, left),
		candidates: candidates.map((arm) => {
			const right = summarizeArm(arm, metric);
			return {
				...side(arm, right),
				comparison: compare(base, arm, metric, left, right),
			};
		}),
	};
}

type Row = ExternalComparison["rows"][number];
export function comparisonGroups(
	arms: Arm[],
	pairs: Pair[],
	input: GroupQuery,
) {
	const { view, metric } = input;
	const category = "category" in input ? input.category : undefined;
	const keys = new Set<string>();
	const grouped = arms.map((arm) => {
		const groups = new Map<string, Observation[]>();
		for (const c of arm.cells) {
			if (
				"item_key" in input &&
				input.item_key &&
				c.item_key !== input.item_key
			)
				continue;
			// '!' sorts before any valid label byte, including on prefix ties.
			const position =
				view === "categories"
					? c.category
					: view === "items"
						? c.item_key
						: `${c.item_key}!${String(c.trial_index).padStart(4, "0")}`;
			// Any arm can admit the row; keep every arm's evidence at that position.
			if (category === undefined || c.category === category) keys.add(position);
			const cells = groups.get(position);
			if (cells) cells.push(c);
			else groups.set(position, [c]);
		}
		return groups;
	});
	function member(arm: Arm) {
		const first = arm.cells[0];
		return {
			summary: summarize(arm, metric, false),
			category: first?.category ?? null,
			cell:
				view === "trials" && first
					? {
							attempt_index: first.attempt_index,
							outcome: first.outcome,
							value: first.value,
						}
					: null,
		};
	}
	function row(position: string): Row {
		const subset = arms.map((arm, i) => ({
			...arm,
			cells: grouped[i]!.get(position) ?? [],
		}));
		const base = subset[0]!;
		const first = subset.find((arm) => arm.cells.length)!.cells[0]!;
		const baseline = member(base);
		return {
			category: view === "categories" ? first.category : null,
			item_key: view !== "categories" ? first.item_key : null,
			trial_index: view === "trials" ? first.trial_index : null,
			baseline,
			candidates: subset.slice(1).map((arm, i) => {
				const candidate = member(arm);
				// A filter cannot rehabilitate a partial selection or hide a mismatched plan.
				const comparison = compare(
					base,
					arm,
					metric,
					baseline.summary,
					candidate.summary,
					pairs[i]!,
				);
				const changes = comparison.changes;
				const change =
					view !== "trials" || !changes
						? null
						: changes.improved
							? "improved"
							: changes.regressed
								? "regressed"
								: "unchanged";
				return { ...candidate, comparison, change };
			}),
		};
	}
	return { positions: [...keys].sort(), row };
}
