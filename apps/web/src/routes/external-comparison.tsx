import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { getBaselineMetrics, listExternalRuns } from "../lib/api";
import { type AuthSession, getAuthSession } from "../lib/auth";
import type { OverviewRequest, Selection } from "../lib/external-comparison";
import { sideName } from "./external-comparison-coverage";
import type { Level } from "./external-comparison-detail";
import { OverviewResults } from "./external-comparison-overview";
import {
	ComparisonPages,
	createdAt,
	firstPage,
	type RunOption,
	RunOptions,
	type Trail,
} from "./external-comparison-pages";
import { Results } from "./external-comparison-results";
import {
	sessionKey,
	useHistoryNavigation,
} from "./external-history-navigation";
import {
	EvaluationsHeader,
	ExternalResults,
	LoadError,
	RecordingStatus,
	type Scope,
} from "./external-results";

const options = { gcTime: 0, staleTime: Infinity, retry: false };
function RunCreatedAt({ run }: { run: RunOption }) {
	const date = createdAt(run);
	return date ? (
		<time dateTime={run.created_at}>{date}</time>
	) : (
		<span>Creation time unavailable</span>
	);
}
type Slot = { label: string; run?: RunOption; arm: string };
type OverviewChoice = { request: OverviewRequest; metrics: string[] };
function pickerSlot(index: number): Slot {
	return { label: sideName(index), arm: "" };
}

// Only picker controls and cursor positions survive a return from telemetry.
// Never serialize to history or retain the result, attempt or trace reference.
const returns = new WeakMap<
	AuthSession,
	{
		key: string;
		slots: Slot[];
		pages: Trail;
		levels: Level[];
		overview?: OverviewChoice;
	} & ({ historyVisit: string } | { selection: Selection })
>();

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
				{(scope) => (
					<Workspace
						key={JSON.stringify([...scope, sessionKey()])}
						scope={scope}
					/>
				)}
			</ExternalResults>
		</div>
	);
}

function Workspace({ scope }: { scope: Scope }) {
	const session = getAuthSession()!;
	const { __TSR_key: entry, historyVisit } = useLocation().state;
	const { saved, forget } = useHistoryNavigation(scope);
	const [handoff, setHandoff] = useState(() =>
		historyVisit &&
		saved?.kind === "history" &&
		saved.compare?.visit === historyVisit
			? saved.compare
			: undefined,
	);
	const key = JSON.stringify([...scope, entry]);
	const visit = useId();
	const forgetReturn = useCallback(() => {
		if (returns.get(session)?.key === key) returns.delete(session);
		if (handoff) forget();
	}, [session, key, handoff, forget]);
	const [back] = useState(() => {
		const prior = returns.get(session);
		if (!entry || prior?.key !== key) return;
		if ("selection" in prior) return prior;
		// History owns the selection, even after a detour through telemetry.
		if (handoff && prior.historyVisit === handoff.visit)
			return { ...prior, selection: handoff.selection };
	});

	const [slots, setSlots] = useState(
		() => back?.slots ?? [pickerSlot(0), pickerSlot(1)],
	);
	const [pages, setPages] = useState(back?.pages ?? firstPage);
	const [metric, setMetric] = useState(back?.selection.metric ?? "");
	const [selection, setSelection] = useState<Selection | undefined>(
		back?.selection ?? handoff?.selection,
	);
	const [overview, setOverview] = useState(back?.overview);
	const [levels, setLevels] = useState<Level[]>(
		back?.levels ??
			(handoff ? [{ filter: { view: "categories" }, trail: firstPage }] : []),
	);
	const [pickerVersion, setPickerVersion] = useState(0);
	const focus = useRef<string | null>(null);
	const cursor = pages.cursors.at(-1);
	// Forward to telemetry and Back can revisit the same entry more than once.
	useEffect(() => {
		if (!back || selection !== back.selection || levels !== back.levels)
			returns.delete(session);
	}, [session, back, selection, levels]);
	const runs = useQuery({
		...options,
		queryKey: [...scope, "picker", visit, pickerVersion, cursor],
		enabled: !selection && !overview,
		queryFn: ({ signal }) => listExternalRuns(scope[3], cursor, signal),
	});
	const baseline = slots[0]!.run?.id;
	const metrics = useQuery({
		...options,
		queryKey: [...scope, "metrics", visit, pickerVersion, baseline],
		enabled: !!baseline && !selection && !overview,
		queryFn: ({ signal }) => getBaselineMetrics(scope[3], baseline!, signal),
	});
	const sides = slots.map(({ run, arm }) => ({ run_id: run?.id ?? "", arm }));
	const incomplete = sides.findIndex(({ run_id, arm }) => !run_id || !arm);
	useEffect(() => {
		if (
			!selection &&
			!overview &&
			focus.current &&
			runs.data &&
			(focus.current !== "metric" || metrics.data)
		) {
			document.getElementById(focus.current)?.focus();
			focus.current = null;
		}
	}, [selection, overview, runs.data, slots, metrics.data]);
	const armsReady =
		runs.isSuccess &&
		slots.every(
			(s) =>
				s.run &&
				s.run.state !== "uploading" &&
				s.run.manifest.arms.some((a) => a.arm === s.arm),
		) &&
		new Set(sides.map((s) => `${s.run_id}:${s.arm}`)).size === slots.length;
	const ready = armsReady && metrics.data?.some((d) => d.name === metric);
	const overviewReady = armsReady && slots.length === 2 && metrics.isSuccess;
	function update(index: number, next: Slot) {
		setSlots(slots.map((s, i) => (i === index ? next : s)));
	}
	function openMetric(nextMetric: string, arms: Omit<Selection, "metric">) {
		setMetric(nextMetric);
		setLevels([{ filter: { view: "categories" }, trail: firstPage }]);
		setSelection({ ...arms, metric: nextMetric });
	}
	function edit(refreshPicker: boolean) {
		if (handoff || refreshPicker) forgetReturn();
		setHandoff(undefined);
		if (refreshPicker) {
			// Previously authorized options are not a fresh picker after denial.
			setSlots([pickerSlot(0), pickerSlot(1)]);
			setMetric("");
			setPages(firstPage);
			setPickerVersion((version) => version + 1);
		}
		focus.current = "run-0";
		setOverview(undefined);
		setSelection(undefined);
	}
	if (selection)
		return (
			<Results
				scope={scope}
				selection={selection}
				levels={levels}
				setLevels={setLevels}
				onUnavailable={() => {
					forgetReturn();
					setOverview(undefined);
				}}
				backToOverview={overview && (() => setSelection(undefined))}
				restoreFocus={!!back && levels === back.levels}
				remember={() => {
					if (entry)
						returns.set(session, {
							key,
							pages,
							...(handoff ? { historyVisit: handoff.visit } : { selection }),
							overview,
							levels,
							slots: slots.map(({ label, run, arm }) => ({
								label,
								arm,
								run: run && {
									id: run.id,
									state: run.state,
									created_at: run.created_at,
									manifest: {
										runner: run.manifest.runner,
										model: run.manifest.model,
										revision: run.manifest.revision,
										arms: run.manifest.arms,
									},
								},
							})),
						});
				}}
				edit={edit}
			/>
		);
	if (overview)
		return (
			<OverviewResults
				scope={scope}
				request={overview.request}
				metrics={overview.metrics}
				edit={edit}
				open={(name) => {
					const { version, baseline, candidates } = overview.request;
					openMetric(name, { version, baseline, candidates });
				}}
			/>
		);
	if (runs.isError)
		return (
			<LoadError
				error={runs.error}
				retry={() => {
					focus.current = "run-0";
					void runs.refetch();
				}}
			/>
		);
	const available = new Map<string, RunOption>(
		runs.data?.items.map((run) => [run.id, run]),
	);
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
			<div className="flex flex-wrap items-center justify-between gap-4 p-4 sm:px-6">
				<div className="space-y-1">
					<h3 className="text-lg font-semibold">Select arms</h3>
					<p className="text-muted-foreground">
						Choose a baseline and up to four distinct candidates. Uploading runs
						must be sealed first.
					</p>
				</div>
				<ComparisonPages
					label="runs"
					className="max-sm:w-full max-sm:[&>span]:basis-full max-sm:[&>button]:min-h-11 max-sm:[&>button]:px-3"
					trail={pages}
					next={next}
					loading={runs.isPending}
					change={setPages}
				/>
			</div>
			{slots.map(({ label, run, arm }, index) => (
				<div
					key={label}
					className="grid items-start gap-x-6 gap-y-4 p-4 sm:px-6 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
				>
					<div className="col-span-full flex flex-wrap items-center gap-2">
						<h4 className="text-sm font-semibold">{label}</h4>
						{run && <RecordingStatus state={run.state} />}
					</div>
					<div className="grid min-w-0 grid-cols-1 gap-2">
						<Label htmlFor={`run-${index}`}>{label} run</Label>
						<Select
							className="min-h-11 truncate"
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
							<RunOptions available={available} />
						</Select>
						{run && (
							<div className="space-y-1 text-xs break-words text-muted-foreground">
								<p>
									{run.manifest.model} · {run.manifest.revision} ·{" "}
									<RunCreatedAt run={run} />
								</p>
								<p className="font-mono">{run.id}</p>
							</div>
						)}
					</div>
					<div className="grid min-w-0 grid-cols-1 gap-2">
						<Label htmlFor={`arm-${index}`}>{label} arm</Label>
						<Select
							className="min-h-11 truncate"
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
							className="col-span-full min-h-11 justify-self-end"
							variant="outline"
							aria-label={`Remove ${label}`}
							onClick={() => {
								focus.current = `run-${Math.min(index, slots.length - 2)}`;
								setSlots(
									slots
										.filter((s) => s.label !== label)
										.map((s, i) => ({ ...s, label: pickerSlot(i).label })),
								);
							}}
						>
							Remove
						</Button>
					)}
				</div>
			))}
			<div className="flex flex-wrap items-end gap-x-3 gap-y-4 p-4 sm:px-6">
				<Button
					variant="outline"
					className="min-h-11"
					disabled={slots.length >= 5}
					onClick={() => {
						focus.current = `run-${slots.length}`;
						setSlots([...slots, pickerSlot(slots.length)]);
					}}
				>
					Add candidate
				</Button>
				<div className="grid min-w-0 grow basis-full grid-cols-1 gap-2 md:ml-auto md:max-w-sm md:basis-40">
					<Label htmlFor="metric">Metric</Label>
					<Select
						className="min-h-11 truncate"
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
				<div className="flex w-full flex-wrap gap-2 md:w-auto">
					<Button
						variant={overviewReady && !ready ? "outline" : "default"}
						className="min-h-11 grow px-3 md:grow-0"
						disabled={!ready}
						onClick={() => {
							if (!ready) return;
							openMetric(metric, {
								version: "comparison.v1",
								baseline: sides[0]!,
								candidates: sides.slice(1),
							});
						}}
					>
						Compare
					</Button>
					<Button
						variant={overviewReady && !ready ? "default" : "outline"}
						className="min-h-11 grow px-3 md:grow-0"
						disabled={!overviewReady}
						onClick={() => {
							if (!overviewReady) return;
							setOverview({
								request: {
									version: "comparison.v1",
									view: "overview",
									baseline: sides[0]!,
									candidates: [sides[1]!],
								},
								metrics: metrics.data.map(({ name }) => name),
							});
						}}
					>
						Compare all metrics
					</Button>
				</div>
				<p
					role="status"
					className="basis-full text-xs text-muted-foreground empty:hidden"
				>
					{incomplete === 0
						? "To compare: Choose a baseline run and arm."
						: incomplete > 0
							? `To compare: Choose a run and arm for ${sideName(incomplete)}.`
							: !metric && metrics.isSuccess
								? overviewReady
									? "To compare: Choose a metric or compare all metrics."
									: "To compare: Choose a metric."
								: null}
				</p>
				{slots.length > 2 && (
					<p className="basis-full text-xs text-muted-foreground">
						Comparing all metrics requires exactly one candidate.
					</p>
				)}
			</div>
			{metrics.isFetching && (
				<p role="status" className="p-4">
					Loading baseline metrics…
				</p>
			)}
			{metrics.isError && (
				<LoadError
					error={metrics.error}
					retry={() => {
						focus.current = "metric";
						void metrics.refetch();
					}}
				/>
			)}
		</Card>
	);
}
