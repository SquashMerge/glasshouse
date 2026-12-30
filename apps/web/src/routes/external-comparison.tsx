import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { listExternalRuns, getBaselineMetrics } from "../lib/api";
import type { Selection } from "../lib/external-comparison";
import { getAuthSession, type AuthSession } from "../lib/auth";
import { sideName } from "./external-comparison-coverage";
import type { Level } from "./external-comparison-detail";
import {
	ComparisonPages,
	RunOptions,
	createdAt,
	type RunOption,
	firstPage,
	type Trail,
} from "./external-comparison-pages";
import { Results } from "./external-comparison-results";
import {
	useHistoryNavigation,
	sessionKey,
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
		enabled: !selection,
		queryFn: ({ signal }) => listExternalRuns(scope[3], cursor, signal),
	});
	const baseline = slots[0]!.run?.id;
	const metrics = useQuery({
		...options,
		queryKey: [...scope, "metrics", visit, pickerVersion, baseline],
		enabled: !!baseline && !selection,
		queryFn: ({ signal }) => getBaselineMetrics(scope[3], baseline!, signal),
	});
	const sides = slots.map(({ run, arm }) => ({ run_id: run?.id ?? "", arm }));
	const incomplete = sides.findIndex(({ run_id, arm }) => !run_id || !arm);
	useEffect(() => {
		if (
			!selection &&
			focus.current &&
			runs.data &&
			(focus.current !== "metric" || metrics.data)
		) {
			document.getElementById(focus.current)?.focus();
			focus.current = null;
		}
	}, [selection, runs.data, slots, metrics.data]);
	const ready =
		runs.isSuccess &&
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
				levels={levels}
				setLevels={setLevels}
				onUnavailable={forgetReturn}
				restoreFocus={!!back && levels === back.levels}
				remember={() => {
					if (entry)
						returns.set(session, {
							key,
							pages,
							...(handoff ? { historyVisit: handoff.visit } : { selection }),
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
				edit={(refreshPicker) => {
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
					setSelection(undefined);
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
			<div className="flex flex-wrap items-center justify-between gap-4 p-4">
				<div className="space-y-1">
					<h3 className="text-lg font-semibold">Select arms</h3>
					<p className="text-muted-foreground">
						Choose a baseline and up to four distinct candidates. Uploading runs
						must be sealed first.
					</p>
				</div>
				<ComparisonPages
					label="runs"
					trail={pages}
					next={next}
					loading={runs.isPending}
					change={setPages}
				/>
			</div>
			{slots.map(({ label, run, arm }, index) => (
				<div
					key={label}
					className="grid grid-cols-1 items-start gap-4 p-4 lg:grid-cols-[9rem_minmax(0,2fr)_minmax(0,1fr)_6rem]"
				>
					<div className="space-y-2">
						<h4 className="font-semibold">{label}</h4>
						{run && <RecordingStatus state={run.state} />}
					</div>
					<div className="grid min-w-0 grid-cols-1 gap-2">
						<Label htmlFor={`run-${index}`}>{label} run</Label>
						<Select
							className="truncate"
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
							<div className="space-y-1 text-xs text-muted-foreground">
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
							className="truncate"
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
			<div className="flex flex-wrap items-end gap-4 p-4">
				<Button
					variant="outline"
					className="min-h-10"
					disabled={slots.length >= 5}
					onClick={() => {
						focus.current = `run-${slots.length}`;
						setSlots([...slots, pickerSlot(slots.length)]);
					}}
				>
					Add candidate
				</Button>
				<div className="grid min-w-0 grow grid-cols-1 gap-2 sm:ml-auto sm:max-w-sm">
					<Label htmlFor="metric">Metric</Label>
					<Select
						className="truncate"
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
						if (!ready) return;
						setLevels([{ filter: { view: "categories" }, trail: firstPage }]);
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
				<p
					role="status"
					className="basis-full text-xs text-muted-foreground empty:hidden"
				>
					{incomplete === 0
						? "To compare: Choose a baseline run and arm."
						: incomplete > 0
							? `To compare: Choose a run and arm for ${sideName(incomplete)}.`
							: !metric && metrics.isSuccess
								? "To compare: Choose a metric."
								: null}
				</p>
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
