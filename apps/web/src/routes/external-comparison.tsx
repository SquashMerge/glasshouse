import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import {
	type ExternalRunSummary,
	listExternalRuns,
	getBaselineMetrics,
	compareExternalRuns,
} from "../lib/api";
import type { Selection, Side, Pair } from "../lib/external-comparison";
import { EvaluationsHeader } from "./evaluations";
import {
	ExternalResults,
	LoadError,
	RecordingStatus,
	type Scope,
} from "./external-results";

const options = { gcTime: 0, staleTime: Infinity, retry: false };
type Slot = { label: string; run?: ExternalRunSummary; arm: string };
function pickerSlot(index: number): Slot {
	return { label: index ? `Candidate ${index}` : "Baseline", arm: "" };
}

export function ExternalComparisonPage() {
	return (
		<div className="space-y-6 text-sm [overflow-wrap:anywhere]">
			<EvaluationsHeader external />
			<div className="space-y-2">
				<Link
					className="rounded-sm text-link underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring"
					to="/evaluations/external"
				>
					Back to external runs
				</Link>
				<h2 className="text-2xl font-semibold">Compare external runs</h2>
				<p className="text-muted-foreground">
					Client-reported evidence · Managed gate: not applicable.
				</p>
			</div>
			<ExternalResults>
				{(scope) => <Workspace key={JSON.stringify(scope)} scope={scope} />}
			</ExternalResults>
		</div>
	);
}

function Workspace({ scope }: { scope: Scope }) {
	const [slots, setSlots] = useState(() => [pickerSlot(0), pickerSlot(1)]);
	const [pages, setPages] = useState<string[]>([]);
	const [metric, setMetric] = useState("");
	const [selection, setSelection] = useState<Selection>();
	const cursor = pages.at(-1);
	const runs = useQuery({
		...options,
		queryKey: [...scope, "picker", cursor],
		queryFn: ({ signal }) => listExternalRuns(scope[3], cursor, signal),
	});
	const baseline = slots[0]!.run?.id;
	const metrics = useQuery({
		...options,
		queryKey: [...scope, "metrics", baseline],
		enabled: !!baseline,
		queryFn: ({ signal }) => getBaselineMetrics(scope[3], baseline!, signal),
	});
	const sides = slots.map(({ run, arm }) => ({ run_id: run?.id ?? "", arm }));
	const ready =
		slots.every(
			(s) =>
				s.run &&
				s.run.state !== "uploading" &&
				s.run.manifest.arms.some((a) => a.arm === s.arm),
		) &&
		new Set(sides.map((s) => `${s.run_id}:${s.arm}`)).size === slots.length &&
		metrics.data?.some((d) => d.name === metric);
	function update(index: number, next: Slot) {
		setSlots(slots.map((s, i) => (i === index ? next : s)));
	}
	if (selection)
		return (
			<Results
				scope={scope}
				selection={selection}
				edit={() => setSelection(undefined)}
			/>
		);
	if (runs.isError)
		return <LoadError error={runs.error} retry={() => void runs.refetch()} />;
	const available = new Map(runs.data?.items.map((run) => [run.id, run]));
	for (const { run } of slots) if (run) available.set(run.id, run);
	if (!available.size && !runs.data)
		return <p role="status">Loading external runs…</p>;
	if (!available.size && !cursor)
		return (
			<Card className="space-y-2 bg-card p-6">
				<h3 className="text-lg font-semibold">No external runs yet</h3>
				<p>Report and seal runs in this project to compare their arms.</p>
			</Card>
		);
	const next = runs.data?.next_cursor;
	return (
		<Card className="divide-y bg-card">
			<div className="flex flex-wrap items-center justify-between gap-4 p-4">
				<div className="space-y-1">
					<h3 className="text-lg font-semibold">Select arms</h3>
					<p className="text-muted-foreground">
						Choose a baseline and up to four distinct candidates. Uploading runs
						must be sealed first.
					</p>
				</div>
				<nav
					aria-label="Run pages"
					className="flex flex-wrap items-center gap-2"
				>
					<span role="status" className="mr-2 text-muted-foreground">
						{runs.isPending ? "Loading runs…" : `Page ${pages.length + 1}`}
					</span>
					<Button
						variant="outline"
						disabled={!pages.length || runs.isPending}
						onClick={() => setPages(pages.slice(0, -1))}
					>
						Previous runs
					</Button>
					<Button
						variant="outline"
						disabled={!next}
						onClick={() => next && setPages([...pages, next])}
					>
						Next runs
					</Button>
				</nav>
			</div>
			{slots.map(({ label, run, arm }, index) => (
				<div
					key={label}
					className="grid items-start gap-4 p-4 lg:grid-cols-[8rem_minmax(0,2fr)_minmax(0,1fr)_6rem]"
				>
					<div className="space-y-2">
						<h4 className="font-semibold">{label}</h4>
						{run && <RecordingStatus state={run.state} />}
					</div>
					<div className="grid min-w-0 gap-2">
						<Label htmlFor={`run-${index}`}>{label} run</Label>
						<Select
							id={`run-${index}`}
							value={run?.id ?? ""}
							onChange={(e) => {
								if (!index) setMetric("");
								update(index, {
									label,
									run: available.get(e.target.value),
									arm: "",
								});
							}}
						>
							<option value="">Select a run</option>
							{[...available.values()].map((r) => (
								<option
									key={r.id}
									disabled={r.state === "uploading"}
									value={r.id}
								>
									{r.manifest.runner} · {r.state.replace("_", " ")} · {r.id}
								</option>
							))}
						</Select>
						{run && (
							<span className="font-mono text-xs text-muted-foreground">
								{run.id}
							</span>
						)}
					</div>
					<div className="grid min-w-0 gap-2">
						<Label htmlFor={`arm-${index}`}>{label} arm</Label>
						<Select
							id={`arm-${index}`}
							disabled={!run}
							value={arm}
							onChange={(e) =>
								update(index, { label, run, arm: e.target.value })
							}
						>
							<option value="">Select an arm</option>
							{run?.manifest.arms.map((a) => (
								<option
									key={a.arm}
									value={a.arm}
									disabled={slots.some(
										(s, i) =>
											i !== index && s.run?.id === run.id && s.arm === a.arm,
									)}
								>
									{a.arm} · {a.build}
								</option>
							))}
						</Select>
					</div>
					{index > 0 && slots.length > 2 && (
						<Button
							className="lg:mt-6"
							variant="outline"
							aria-label={`Remove ${label}`}
							onClick={() =>
								setSlots(
									slots
										.filter((s) => s.label !== label)
										.map((s, i) => ({ ...s, label: pickerSlot(i).label })),
								)
							}
						>
							Remove
						</Button>
					)}
				</div>
			))}
			<div className="flex flex-wrap items-end gap-4 p-4">
				<Button
					variant="outline"
					className="min-h-10"
					disabled={slots.length >= 5}
					onClick={() => setSlots([...slots, pickerSlot(slots.length)])}
				>
					Add candidate
				</Button>
				<div className="grid min-w-0 grow gap-2 sm:ml-auto sm:max-w-sm">
					<Label htmlFor="metric">Metric</Label>
					<Select
						id="metric"
						disabled={!metrics.data}
						value={metric}
						onChange={(e) => setMetric(e.target.value)}
					>
						<option value="">
							{baseline ? "Select a metric" : "Choose a baseline run first"}
						</option>
						{metrics.data?.map((d) => (
							<option key={d.name} value={d.name}>
								{d.name} · {d.type}
								{d.type === "numeric" && d.unit ? ` (${d.unit})` : ""}
							</option>
						))}
					</Select>
				</div>
				<Button
					className="min-h-11"
					disabled={!ready}
					onClick={() => {
						if (ready)
							setSelection({
								version: "comparison.v1",
								baseline: sides[0]!,
								candidates: sides.slice(1),
								metric,
							});
					}}
				>
					Compare
				</Button>
			</div>
			{metrics.isFetching && (
				<p role="status" className="p-4">
					Loading baseline metrics…
				</p>
			)}
			{metrics.isError && (
				<LoadError error={metrics.error} retry={() => void metrics.refetch()} />
			)}
		</Card>
	);
}

function Results({
	scope,
	selection,
	edit,
}: {
	scope: Scope;
	selection: Selection;
	edit: () => void;
}) {
	const request = { ...selection, view: "summary" as const };
	const result = useQuery({
		...options,
		queryKey: [...scope, "compare", request],
		queryFn: ({ signal }) => compareExternalRuns(scope[3], request, signal),
	});
	return (
		<section className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h3 className="text-lg font-semibold">
					Whole-arm coverage · {selection.metric}
				</h3>
				<Button variant="outline" onClick={edit}>
					Edit selection
				</Button>
			</div>
			{result.isError ? (
				<LoadError error={result.error} retry={() => void result.refetch()} />
			) : !result.data ? (
				<p role="status">Comparing arms…</p>
			) : (
				<Card className="divide-y bg-card">
					{[result.data.baseline, ...result.data.candidates].map(
						(side: Side & { comparison?: Pair }, i) => (
							<div key={`${side.run_id}:${side.arm}`} className="space-y-2 p-4">
								<h4 className="font-semibold">
									{pickerSlot(i).label} · {side.arm} · {side.build}
								</h4>
								<RecordingStatus state={side.state} />
								<p className="font-mono text-xs">{side.run_id}</p>
								<p>
									{side.summary.denominator} supplied ·{" "}
									{side.summary.coverage.eligible} eligible ·{" "}
									{side.summary.coverage.planned} planned
								</p>
								{side.comparison && (
									<p>
										{side.comparison.compatibility} ·{" "}
										{side.comparison.reasons.join(", ")} ·{" "}
										{side.comparison.both_supplied} both supplied ·{" "}
										{side.comparison.paired} paired
									</p>
								)}
							</div>
						),
					)}
				</Card>
			)}
		</section>
	);
}
