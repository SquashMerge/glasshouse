import {
	type Arm,
	armCompatibility,
	summarizeArm,
} from "./external-comparison.js";

// The reader supplies a bounded, authorized selection with latest cells for this metric.
export function projectHistory(
	base: Arm,
	candidates: readonly Arm[],
	metric: string,
) {
	const seen = new Set<string>();
	function point(arm: Arm) {
		const key = `${arm.run_id}:${arm.arm}`;
		if (seen.has(key)) throw new RangeError("Duplicate run and arm");
		seen.add(key);

		const { compatibility, reasons } = armCompatibility(
			base,
			arm,
			metric,
			"any_build",
		);
		const stats = summarizeArm(arm, metric);
		const observation = {
			run_id: arm.run_id,
			arm: arm.arm,
			build: arm.build,
			sealed_at: arm.sealed_at,
			state: arm.state,
			reasons,
			coverage: stats.coverage,
			denominator: stats.denominator,
			omitted: stats.omitted,
			distinct_items: stats.distinct_items,
		};
		if (compatibility !== "strict")
			return { ...observation, compatibility, summary: null };
		return {
			...observation,
			compatibility: "compatible" as const,
			summary: {
				true_count: stats.true_count,
				rate: stats.rate,
				mean: stats.mean,
				median: stats.median,
				p25: stats.p25,
				p75: stats.p75,
				p90: stats.p90,
				descriptive_wilson_95: stats.descriptive_wilson_95,
			},
		};
	}
	return { baseline: point(base), points: candidates.map(point) };
}
