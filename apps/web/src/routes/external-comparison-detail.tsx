import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import type {
	Comparison,
	ComparisonRow,
	Group,
	Member,
	Side,
	Target,
	View,
} from "../lib/external-comparison";
import type { ExternalTrial } from "../lib/api";
import { AttemptResult } from "./external-trial";
import type { Trail } from "./external-comparison-pages";
import { MetricValue, sideName, unitFor } from "./external-comparison-coverage";

export const titles = {
	categories: "Categories",
	items: "Items",
	trials: "Trials",
	evidence: "Attempts",
};
export type Level = { filter: View; trail: Trail };
const outcomes = {
	failed: "Failed",
	excluded: "Excluded",
	unavailable: "Unavailable",
	measured: "Measured",
};

function MemberValue({
	member,
	row,
	side,
	index,
	metric,
	open,
}: {
	member: Member;
	row: ComparisonRow;
	side: Side;
	index: number;
	metric: string;
	open: (filter: View) => void;
}) {
	const { cell, summary, category } = member;
	const unit = unitFor(side, metric);
	const candidate = row.candidates[index - 1];
	if (!summary.coverage.planned)
		return <span className="text-muted-foreground">Unplanned</span>;
	if (!cell)
		return (
			<div className="space-y-1">
				{row.item_key && <p className="text-muted-foreground">{category}</p>}
				<MetricValue summary={summary} unit={unit} />
				<p className="text-xs text-muted-foreground">
					{summary.denominator} supplied · {summary.coverage.eligible} eligible
					· {summary.coverage.planned} planned
				</p>
				{candidate && (
					<p className="text-xs text-muted-foreground">
						{candidate.comparison.both_supplied} both supplied ·{" "}
						{candidate.comparison.paired} paired
					</p>
				)}
			</div>
		);
	const value =
		cell.value === null
			? "Metric omitted"
			: typeof cell.value === "string"
				? `Measured · ${cell.value}`
				: `${String(cell.value)}${unit ? ` ${unit}` : ""}`;
	return (
		<div className="space-y-1">
			<p className="text-xs text-muted-foreground">{category}</p>
			<p className="font-medium">
				{cell.outcome === "measured"
					? value
					: cell.outcome
						? outcomes[cell.outcome]
						: "Missing"}
			</p>
			{candidate?.comparison.can_classify_changes && candidate.change && (
				<p className="text-xs capitalize">{candidate.change}</p>
			)}
			{cell.attempt_index !== null && (
				<Button
					variant="link"
					size="sm"
					className="relative px-0"
					onClick={() =>
						open({
							view: "evidence",
							target: {
								run_id: side.run_id,
								arm: side.arm,
								item_key: row.item_key!,
								trial_index: row.trial_index!,
								attempt_index: cell.attempt_index!,
							},
						})
					}
				>
					Attempts · latest {cell.attempt_index}
					<span className="sr-only">{` for ${sideName(index)}, ${row.item_key}, trial ${row.trial_index}`}</span>
				</Button>
			)}
		</div>
	);
}
export function Groups({
	data,
	filter,
	open,
}: {
	data: Comparison;
	filter: Group;
	open: (filter: View) => void;
}) {
	const sides = [data.baseline, ...data.candidates];
	if (!data.rows.length)
		return (
			<p role="status">
				No planned {filter.view} here. Choose another group or edit the
				selection.
			</p>
		);
	return (
		<Card
			className="overflow-x-auto bg-card focus-visible:ring-2 focus-visible:ring-ring"
			role="region"
			aria-label="Comparison rows"
			tabIndex={0}
		>
			<table
				className="w-full text-left tabular-nums [&_td]:min-w-40 [&_td]:p-4 [&_td]:align-top [&_th]:min-w-36 [&_th]:p-4"
				aria-label={titles[filter.view]}
			>
				<thead className="bg-muted">
					<tr>
						<th scope="col">
							{filter.view === "categories"
								? "Category"
								: filter.view === "items"
									? "Item"
									: "Trial"}
						</th>
						{sides.map((s, i) => (
							<th scope="col" key={`${s.run_id}:${s.arm}`}>
								{sideName(i)}
								<span className="block font-normal text-muted-foreground">
									{s.arm}
								</span>
							</th>
						))}
					</tr>
				</thead>
				<tbody className="divide-y">
					{data.rows.map((row) => (
						<tr
							key={JSON.stringify([
								row.category,
								row.item_key,
								row.trial_index,
							])}
						>
							<th scope="row" className="align-top">
								<p className="font-mono">{row.category ?? row.item_key}</p>
								{filter.view === "categories" ? (
									<Button
										variant="link"
										size="sm"
										className="relative px-0"
										onClick={() =>
											open({ view: "items", category: row.category! })
										}
									>
										View items
										<span className="sr-only">{` in ${row.category}`}</span>
									</Button>
								) : filter.view === "items" ? (
									<Button
										variant="link"
										size="sm"
										className="relative px-0"
										onClick={() =>
											open({
												view: "trials",
												category: filter.category,
												item_key: row.item_key!,
											})
										}
									>
										View trials
										<span className="sr-only">{` for ${row.item_key}`}</span>
									</Button>
								) : (
									<p className="text-muted-foreground">
										Trial {row.trial_index}
									</p>
								)}
							</th>
							{sides.map((s, i) => (
								<td key={`${s.run_id}:${s.arm}`}>
									<MemberValue
										member={i ? row.candidates[i - 1]! : row.baseline}
										row={row}
										side={s}
										index={i}
										metric={data.metric}
										open={open}
									/>
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</Card>
	);
}

export function Attempts({
	trial,
	target,
	choose,
	remember,
}: {
	trial: ExternalTrial;
	target: Target;
	choose: (t: Target) => void;
	remember: () => void;
}) {
	const current = trial.attempts.find(
		(a) =>
			a.attempt_index === (target.attempt_index ?? trial.latest_attempt_index),
	);
	return (
		<Card className="divide-y bg-card">
			<div className="space-y-2 p-4">
				<h5 className="font-semibold">
					{trial.category} · {trial.item_key} · Trial {trial.trial_index}
				</h5>
				<p className="font-mono text-xs text-muted-foreground">
					Run {target.run_id} · Arm {target.arm}
				</p>
				<p className="text-muted-foreground">
					Inspect a reported attempt. Live telemetry is checked separately and
					can expire.
				</p>
				<div className="flex flex-wrap gap-2">
					{trial.attempts.map((a) => (
						<Button
							key={a.id}
							variant={a === current ? "secondary" : "outline"}
							aria-pressed={a === current}
							className="aria-pressed:ring-1 aria-pressed:ring-accent aria-pressed:text-link"
							onClick={() => {
								if (a !== current)
									choose({ ...target, attempt_index: a.attempt_index });
							}}
						>
							Attempt {a.attempt_index} ·{" "}
							{a.attempt_index === trial.latest_attempt_index
								? "Latest"
								: "Earlier"}
						</Button>
					))}
				</div>
			</div>
			{current ? (
				<div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-4">
					<div>
						<p className="font-semibold">Attempt {current.attempt_index}</p>
						<p className="text-xs text-muted-foreground">
							Received{" "}
							<time dateTime={current.received_at}>
								{current.received_at.replace("T", " ").replace("Z", " UTC")}
							</time>
						</p>
					</div>
					<AttemptResult attempt={current} onNavigate={remember} />
				</div>
			) : (
				<p className="p-4">No attempt reported</p>
			)}
		</Card>
	);
}
