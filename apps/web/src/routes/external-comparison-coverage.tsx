import { Card } from "../components/ui/card";
import type {
	Comparison,
	MetricSummary,
	Pair,
	Side,
} from "../lib/external-comparison";
import { RecordingStatus } from "./external-results";

export function sideName(i: number) {
	return i ? `Candidate ${i}` : "Baseline";
}
const format = new Intl.NumberFormat("en", { maximumSignificantDigits: 5 });
const percent = (value: number) => `${format.format(value * 100)}%`;
export function unitFor(side: Side, metric: string) {
	const d = side.manifest.definitions.find((d) => d.name === metric);
	return d?.type === "numeric" ? d.unit : undefined;
}
export function MetricValue({
	summary,
	unit,
	medianLabelClassName,
}: {
	summary: MetricSummary;
	unit?: string;
	medianLabelClassName?: string;
}) {
	if (!summary.denominator) return <span>No supplied value</span>;
	if (summary.rate !== null)
		return (
			<span>
				{summary.true_count} true · {percent(summary.rate)}
			</span>
		);
	if (summary.median !== null)
		return (
			<span>
				<span className={medianLabelClassName}>Median </span>
				{format.format(summary.median)} {unit}
			</span>
		);
	if (summary.frequencies)
		return (
			<span>
				{summary.frequencies.map((f) => `${f.value}: ${f.count}`).join(" · ")}
			</span>
		);
	return <span>No declared aggregate</span>;
}
const descriptions: Record<string, string> = {
	partial: "Partial seal",
	outcomes: "Failed or unavailable trials",
	category: "Different categories",
	matrix: "Different trial plans",
	definitions: "Different definitions",
	missing_declaration: "Missing declaration",
	missing_metric: "Metric not defined",
	metric_policy: "Different metric policies",
	omitted_scores: "Omitted scores",
	same_build: "Same build",
	no_pairs: "No common measurements",
	exclusions: "Different exclusions",
	empty_arm: "Empty arm",
	unordered: "Unordered metric",
};
function reasonsText(pair: Pair) {
	return pair.reasons
		.map(
			(reason) =>
				descriptions[reason] ?? `Different ${reason.replaceAll("_", " ")}`,
		)
		.join(" · ");
}
function Reasons({ pair }: { pair: Pair }) {
	return (
		<>
			<span className="font-medium capitalize">{pair.compatibility}</span>
			{pair.reasons.length > 0 && (
				<p className="mt-1 text-xs text-muted-foreground">
					{reasonsText(pair)}
				</p>
			)}
		</>
	);
}
function Interval({ summary }: { summary: MetricSummary }) {
	const bounds = summary.descriptive_wilson_95;
	return (
		bounds && (
			<span>
				{percent(bounds.lower)}–{percent(bounds.upper)} (n={summary.denominator}
				)
			</span>
		)
	);
}
export function PairedDelta({ pair, unit }: { pair: Pair; unit?: string }) {
	const { delta, delta_unit } = pair;
	if (!pair.can_show_headline || delta === null)
		return (
			<div>
				<p className="font-semibold">No paired delta</p>
				<p className="text-xs text-muted-foreground">
					{reasonsText(pair) || "No comparable paired result"}
				</p>
			</div>
		);
	const numeric = delta_unit === "metric_unit";
	const suffix = numeric ? unit : "percentage points";
	return (
		<div className="space-y-1">
			<p className="text-sm font-semibold">
				Paired delta:{" "}
				<span className="font-mono tabular-nums">
					{delta > 0 ? "+" : delta < 0 ? "−" : ""}
					{format.format(Math.abs(delta))}
				</span>
				{suffix && <span className="font-medium"> {suffix}</span>}
			</p>
			{numeric && (
				<p className="text-xs text-muted-foreground">
					Median of trial differences · {pair.paired}{" "}
					{pair.paired === 1 ? "pair" : "pairs"}
					{pair.paired < 10 ? ". Small sample; interpret cautiously." : "."}
				</p>
			)}
		</div>
	);
}

export function ChangeCounts({ pair }: { pair: Pair }) {
	const { changes } = pair;
	return pair.can_classify_changes && changes ? (
		<p className="text-sm text-muted-foreground">
			<span
				className={
					changes.improved
						? "whitespace-nowrap text-success"
						: "whitespace-nowrap"
				}
			>
				{changes.improved} improved
			</span>
			{" · "}
			<span
				className={
					changes.regressed
						? "whitespace-nowrap text-destructive"
						: "whitespace-nowrap"
				}
			>
				{changes.regressed} regressed
			</span>
			{" · "}
			<span className="whitespace-nowrap">{changes.unchanged} unchanged</span>
		</p>
	) : null;
}

function Outcome({
	pair,
	unit,
	left,
	right,
}: {
	pair: Pair;
	unit?: string;
	left: MetricSummary;
	right: MetricSummary;
}) {
	const ratio = pair.available_median_ratio;
	return (
		<div className="space-y-2">
			<PairedDelta pair={pair} unit={unit} />
			<ChangeCounts pair={pair} />
			{pair.can_show_ratio && ratio !== null && (
				<p>
					Available-sample median ratio: {format.format(ratio)}×{" "}
					<span className="text-muted-foreground">
						(candidate ÷ baseline; descriptive, not paired)
					</span>
				</p>
			)}
			{pair.can_show_interval &&
				left.descriptive_wilson_95 &&
				right.descriptive_wilson_95 && (
					<p className="text-xs text-muted-foreground">
						Descriptive 95% Wilson intervals: baseline{" "}
						<Interval summary={left} /> · candidate <Interval summary={right} />
					</p>
				)}
		</div>
	);
}
function CoverageRow({
	side,
	index,
	metric,
	pair,
}: {
	side: Side;
	index: number;
	metric: string;
	pair?: Pair;
}) {
	const { summary, manifest } = side;
	const c = summary.coverage;
	const policy = manifest.comparison?.metrics.find((p) => p.name === metric);
	return (
		<tr className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2 xl:table-row xl:[&>*]:p-4">
			<th scope="row" className="space-y-1 font-normal">
				<p className="font-semibold">
					{sideName(index)} · {side.arm}
				</p>
				<p className="font-mono text-xs text-muted-foreground">{side.build}</p>
				<RecordingStatus state={side.state} />
				<p className="font-mono text-xs text-muted-foreground">{side.run_id}</p>
			</th>
			<td>
				{pair ? (
					<Reasons pair={pair} />
				) : (
					<>
						<p className="font-medium">Reference</p>
						<p className="text-xs text-muted-foreground">
							{policy
								? `Direction: ${policy.direction}`
								: "No declared direction"}
						</p>
					</>
				)}
			</td>
			<td className="space-y-1">
				<p className="font-medium">
					{summary.denominator} supplied · {c.eligible} eligible · {c.planned}{" "}
					planned
				</p>
				<p className="text-xs text-muted-foreground">
					{summary.omitted} omitted · {c.missing} missing · {c.excluded}{" "}
					excluded · {c.failed} failed · {c.unavailable} unavailable
				</p>
			</td>
			<td>
				{pair ? (
					<>
						<p>
							{pair.both_supplied} both supplied · {pair.paired} paired
						</p>
						<p className="mt-1 text-xs text-muted-foreground">
							{pair.shared} shared · {pair.baseline_only} baseline only ·{" "}
							{pair.candidate_only} candidate only
						</p>
					</>
				) : (
					<p>{summary.distinct_items} contributing items</p>
				)}
			</td>
			<td>
				<span className="text-muted-foreground xl:hidden">
					Available sample:{" "}
				</span>
				<MetricValue summary={summary} unit={unitFor(side, metric)} />
			</td>
		</tr>
	);
}
export function Coverage({ data }: { data: Comparison }) {
	const { metric, baseline, candidates } = data;
	return (
		<Card className="divide-y bg-card tabular-nums">
			<table
				aria-label="Whole-arm coverage"
				className="block w-full table-fixed text-left align-top xl:table [&_td]:align-top [&_th]:align-top"
			>
				<thead className="bg-muted text-xs text-muted-foreground max-xl:sr-only">
					<tr className="[&>*]:px-4 [&>*]:py-3">
						<th className="w-[24%]">Run / arm</th>
						<th className="w-[15%]">Compatibility</th>
						<th className="w-[26%]">Metric coverage</th>
						<th>Matched trials</th>
						<th className="w-[15%]">Available sample</th>
					</tr>
				</thead>
				<tbody className="block divide-y xl:table-row-group">
					<CoverageRow side={baseline} metric={metric} index={0} />
					{candidates.map((side, i) => (
						<CoverageRow
							key={`${side.run_id}:${side.arm}`}
							side={side}
							metric={metric}
							pair={side.comparison}
							index={i + 1}
						/>
					))}
				</tbody>
			</table>
			<section
				aria-labelledby="external-matched-changes"
				className="space-y-3 p-4"
			>
				<div>
					<h4 id="external-matched-changes" className="font-semibold">
						Matched changes
					</h4>
					<p className="text-xs text-muted-foreground">
						Candidate minus baseline. Only the highest attempt index counts. A
						seal does not verify execution.
					</p>
				</div>
				<div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
					{candidates.map((side, i) => (
						<div
							key={`${side.run_id}:${side.arm}`}
							className="space-y-2 border-l-2 border-accent pl-3"
						>
							<p className="font-medium">
								{sideName(i + 1)} · {side.arm}
							</p>
							<Outcome
								pair={side.comparison}
								unit={unitFor(side, metric)}
								left={baseline.summary}
								right={side.summary}
							/>
						</div>
					))}
				</div>
			</section>
		</Card>
	);
}
