import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { ApiError } from "../lib/api";
import {
	checkRevision,
	comparisonFor,
	historyBaseline,
	historyRuns,
	publicLabel,
	readHistory,
	type HistoryPage,
	type HistorySelection,
	type Revision,
} from "../lib/external-history";
import {
	ComparisonPages,
	firstPage,
	RunOptions,
} from "./external-comparison-pages";
import {
	HistoryEvidence,
	historyLink,
	RecordedAt,
} from "./external-history-evidence";
import {
	sessionKey,
	useHistoryNavigation,
	type Controls,
} from "./external-history-navigation";
import {
	EvaluationsHeader,
	ExternalResults,
	isEvidenceUnavailable,
	LoadError,
	RecordingStatus,
	type Scope,
} from "./external-results";

const options = { gcTime: 0, staleTime: Infinity, retry: false };
const empty: Controls = {
	runId: "",
	arm: "",
	metric: "",
	candidate: "",
	build: "",
};
const labels = {
	suite: "Suite",
	scenario: "Scenario",
	arm: "Revision arm",
	build: "Revision build",
};
const pair = "grid min-w-0 grid-cols-1 gap-2";
const heading =
	"rounded-sm text-lg font-semibold focus-visible:ring-2 focus-visible:ring-ring";

function Field({
	id,
	label,
	value,
	change,
	list,
	optional = false,
}: {
	id: string;
	label: string;
	value: string;
	change: (value: string) => void;
	list?: string;
	optional?: boolean;
}) {
	const invalid = !!value && !publicLabel(value);
	return (
		<div className={pair}>
			<Label htmlFor={id}>{label}</Label>
			<Input
				id={id}
				list={list}
				required={!optional}
				autoComplete="off"
				spellCheck={false}
				aria-invalid={invalid}
				aria-describedby={invalid ? `${id}-error` : undefined}
				value={value}
				onChange={(e) => change(e.target.value)}
			/>
			{invalid && (
				<p id={`${id}-error`} className="text-xs text-destructive">
					Use a public label of 1–48 letters, digits, dots, dashes or
					underscores, starting with a letter or digit. Never enter secrets.
				</p>
			)}
		</div>
	);
}

export function ExternalHistoryPage() {
	const entry = useLocation().state.__TSR_key;

	return (
		<div className="space-y-6 text-sm [overflow-wrap:anywhere]">
			<EvaluationsHeader external />
			<div className="space-y-2">
				<Link className={historyLink} to="/evaluations/external">
					Back to external runs
				</Link>
				<h2 className="text-2xl font-semibold">External run history</h2>
				<p className="text-muted-foreground">
					Inspect client-reported evidence across builds or check one revision.
					Neither a report nor a complete seal proves execution or success.
				</p>
			</div>
			<ExternalResults>
				{(scope) => (
					<HistoryBoundary
						key={JSON.stringify([...scope, sessionKey(), entry])}
						scope={scope}
						entry={entry}
					/>
				)}
			</ExternalResults>
		</div>
	);
}

// A denial tears down all four observers, including any concurrent lookup.
function HistoryBoundary(props: { scope: Scope; entry?: string }) {
	const [error, setError] = useState<Error>();
	return error ? (
		<LoadError error={error} retry={() => setError(undefined)} />
	) : (
		<Workspace {...props} onDenied={setError} />
	);
}

type Request = { prior: HistoryPage[]; firstCursor?: string; sequence: number };
function Workspace({
	scope,
	entry,
	onDenied,
}: {
	scope: Scope;
	entry?: string;
	onDenied: (error: Error) => void;
}) {
	const visit = useId();
	const { saved, remember, forget } = useHistoryNavigation(scope);
	const [back] = useState(() =>
		entry && saved?.entry === entry ? saved : undefined,
	);
	const returned = back?.kind === "history" ? back : undefined;
	const [restoring, setRestoring] = useState(!!back);
	const [pages, setPages] = useState(returned?.pages ?? firstPage);
	const [form, setForm] = useState(returned?.controls ?? empty);
	const [request, setRequest] = useState<Request | undefined>(() =>
		returned
			? { prior: [], firstCursor: returned.cursor, sequence: 0 }
			: undefined,
	);
	const [revision, setRevision] = useState<Revision>(
		back?.kind === "revision"
			? back.revision
			: { suite: "", scenario: "", arm: "", build: "" },
	);
	const [lookup, setLookup] = useState<number | undefined>(
		back?.kind === "revision" ? 0 : undefined,
	);
	const sequence = useRef(0);
	const focus = useRef(back?.focus);
	const { runId, arm, candidate, build } = form;
	const project = scope[3];
	const key = [...scope, "history", sessionKey(), entry, visit];
	const pickerCursor = pages.cursors.at(-1);
	const runs = useQuery({
		...options,
		queryKey: [...key, "picker", pickerCursor],
		queryFn: ({ signal }) => historyRuns(project, pickerCursor, signal),
	});
	const detail = useQuery({
		...options,
		queryKey: [...key, "baseline", runId],
		enabled: !!runId,
		queryFn: ({ signal }) => historyBaseline(project, runId, signal),
	});
	const baseline = detail.data?.run;
	const declaration = detail.data?.declaration;
	const chosen = baseline?.manifest.arms.find((a) => a.arm === arm);
	const metric = detail.data?.metrics.find((m) => m.name === form.metric);
	const selection: HistorySelection | undefined =
		baseline?.sealed_at &&
		baseline.state !== "uploading" &&
		chosen &&
		metric &&
		declaration &&
		publicLabel(candidate) &&
		(!build || publicLabel(build))
			? {
					baseline: {
						run_id: runId,
						arm,
						build: chosen.build,
						sealed_at: baseline.sealed_at,
						state: baseline.state,
					},
					metric,
					suite: declaration.suite,
					scenario: declaration.scenario,
					candidate_arm: candidate,
					build: build || null,
				}
			: undefined;
	const cursor = request?.prior.at(-1)?.next_cursor ?? request?.firstCursor;
	const history = useQuery({
		...options,
		queryKey: [...key, "seals", request?.sequence, selection, cursor],
		enabled: !!selection && !!request,
		queryFn: ({ signal }) =>
			readHistory(project, selection!, cursor, signal, request!.prior),
	});
	const status = useQuery({
		...options,
		queryKey: [
			...key,
			"revision",
			lookup,
			lookup === undefined ? null : revision,
		],
		enabled: lookup !== undefined,
		queryFn: ({ signal }) => checkRevision(project, revision, signal),
	});
	const denied = [runs, detail, history, status]
		.map((q) => q.error)
		.find(isEvidenceUnavailable);
	useLayoutEffect(() => {
		if (denied) {
			forget();
			onDenied(denied);
			return;
		}
		if (!restoring || !back) return;
		// A live first window can move while away. Do not re-arm Forward
		// unless the fresh window still offers that exact comparison.
		forget();
		if (!runs.isSuccess) return;
		if (back.kind === "revision") {
			if (!status.isSuccess) return;
			remember(back);
		} else {
			const page = history.data;
			if (!page) return;
			const target = page.points.find(
				(p) => p.run_id === back.compare?.selection.candidates[0]?.run_id,
			);
			const fresh = target && comparisonFor(page, target);
			remember({
				...back,
				compare:
					back.compare && fresh
						? { visit: back.compare.visit, selection: fresh }
						: undefined,
			});
		}
		setRestoring(false);
	}, [
		denied,
		forget,
		onDenied,
		back,
		restoring,
		runs.isSuccess,
		status.isSuccess,
		history.data,
		remember,
	]);
	useEffect(() => {
		if (restoring || !focus.current) return;
		if (focus.current === "history-window" && history.isFetching) return;
		const target =
			document.getElementById(focus.current) ??
			document.getElementById(
				back?.kind === "revision" ? "revision-result" : "history-result",
			);
		if (target) {
			target.focus();
			focus.current = undefined;
		}
	});
	if (denied) return null;
	if (restoring) {
		if (returned && detail.isSuccess && !selection)
			return (
				<Card className="space-y-3 p-4">
					<p role="alert">The baseline declaration is no longer available.</p>
					<Button
						onClick={() => {
							setRestoring(false);
							change(empty);
						}}
					>
						Choose another baseline
					</Button>
				</Card>
			);
		const failure = [runs, detail, history, status].find((q) => q.error);
		if (failure?.error)
			return (
				<LoadError error={failure.error} retry={() => void failure.refetch()} />
			);
		return <p role="status">Checking access and refreshing evidence…</p>;
	}
	function change(patch: Partial<Controls>) {
		forget();
		setRequest(undefined);
		setForm({ ...form, ...patch });
	}
	function revise(next: Revision) {
		forget();
		setLookup(undefined);
		setRevision(next);
	}
	const available = new Map(runs.data?.items.map((r) => [r.id, r]));
	if (baseline) available.set(baseline.id, baseline);
	const suggestions = new Set(
		[...available.values()].flatMap((r) => r.manifest.arms.map((a) => a.arm)),
	);
	const windows =
		request && history.data
			? [...request.prior, history.data]
			: (request?.prior ?? []);
	const next = history.data?.next_cursor;
	const result = status.data;
	return (
		<>
			<Card className="bg-card">
				<form
					className="space-y-4 p-4"
					autoComplete="off"
					onSubmit={(e) => {
						e.preventDefault();
						if (!selection || !runs.isSuccess || history.isFetching) return;
						forget();
						focus.current = "history-result";
						setRequest({ prior: [], sequence: ++sequence.current });
					}}
				>
					<div className="flex flex-wrap items-center justify-between gap-3">
						<h3 className="text-lg font-semibold">Select a baseline</h3>
						<ComparisonPages
							label="runs"
							trail={pages}
							next={runs.data?.next_cursor}
							loading={runs.isPending}
							change={(p) => {
								forget();
								setPages(p);
							}}
						/>
					</div>
					{runs.isError ? (
						<LoadError error={runs.error} retry={() => void runs.refetch()} />
					) : runs.data && !available.size && !pickerCursor ? (
						<p>
							No external runs yet. Report and seal a declared run in this
							project, or check a revision below.
						</p>
					) : (
						<>
							<p className="text-muted-foreground">
								Choose a sealed run with a pairing declaration. Uploading runs
								cannot be baselines.
							</p>
							<div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
								<div className={pair}>
									<Label htmlFor="history-run">Baseline run</Label>
									<Select
										id="history-run"
										className="truncate"
										value={runId}
										disabled={runs.isPending}
										onChange={(e) =>
											change({ runId: e.target.value, arm: "", metric: "" })
										}
									>
										<RunOptions available={available} />
									</Select>
								</div>
								<div className={pair}>
									<Label htmlFor="history-arm">Baseline arm</Label>
									<Select
										id="history-arm"
										className="truncate"
										value={arm}
										disabled={!declaration}
										onChange={(e) =>
											change({ arm: e.target.value, metric: "" })
										}
									>
										<option value="">Select an arm</option>
										{baseline?.manifest.arms.map((a) => (
											<option key={a.arm} value={a.arm}>
												{a.arm} · {a.build}
											</option>
										))}
									</Select>
								</div>
								<div className={pair}>
									<Label htmlFor="history-metric">Metric</Label>
									<Select
										id="history-metric"
										className="truncate"
										value={form.metric}
										disabled={!chosen}
										onChange={(e) => change({ metric: e.target.value })}
									>
										<option value="">Select a metric</option>
										{detail.data?.metrics.map((m) => (
											<option key={m.name} value={m.name}>
												{m.name} · {m.version} · {m.unit ?? m.type}
											</option>
										))}
									</Select>
								</div>
							</div>
							{detail.isFetching && (
								<p role="status">Loading baseline declaration…</p>
							)}
							{detail.isError && (
								<LoadError
									error={detail.error}
									retry={() => void detail.refetch()}
								/>
							)}
							{baseline && (
								<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
									<RecordingStatus state={baseline.state} />
									<span className="font-mono">{baseline.id}</span>
									{declaration ? (
										<span>
											{declaration.suite} / {declaration.scenario}
											{chosen && ` · ${arm} / ${chosen.build}`}
										</span>
									) : (
										<p role="status">
											No pairing declaration. Choose another sealed run.
										</p>
									)}
								</div>
							)}
							<div className="grid grid-cols-1 items-start gap-4 border-t pt-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
								<Field
									id="candidate"
									label="Candidate arm"
									list="arm-suggestions"
									value={candidate}
									change={(value) => change({ candidate: value })}
								/>
								<datalist id="arm-suggestions">
									{[...suggestions].map((name) => (
										<option key={name} value={name} />
									))}
								</datalist>
								<Field
									id="history-build"
									label="Exact build (optional)"
									value={build}
									optional
									change={(value) => change({ build: value })}
								/>
								<Button
									type="submit"
									className="min-h-11 lg:mt-5"
									disabled={!selection || !runs.isSuccess || history.isFetching}
								>
									View history
								</Button>
							</div>
							<p className="text-xs text-muted-foreground">
								Enter exact, case-sensitive public labels. Arm suggestions come
								from loaded runs only. Leave the build blank to see all builds.
							</p>
						</>
					)}
				</form>
			</Card>
			{request && (
				<section className="space-y-4">
					<h3 id="history-result" tabIndex={-1} className={heading}>
						Sealed history
					</h3>
					{windows.length > 0 && (
						<HistoryEvidence
							windows={windows}
							firstCursor={request.firstCursor}
							remember={(focus, cursor, compare) => {
								if (entry)
									remember({
										kind: "history",
										entry,
										focus,
										cursor,
										pages,
										controls: form,
										compare,
									});
							}}
						/>
					)}
					{history.isFetching && <p role="status">Loading sealed history…</p>}
					{history.isError && (
						<>
							{history.error instanceof ApiError &&
								history.error.status === 400 && (
									<p>
										Check that the baseline arm has planned trials, or restart
										with View history.
									</p>
								)}
							<LoadError
								error={history.error}
								retry={() => {
									focus.current = "history-result";
									void history.refetch();
								}}
							/>
						</>
					)}
					{history.data && (
						<p
							id="history-window"
							tabIndex={-1}
							role="status"
							className="rounded-sm text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
						>
							{!history.data.points.length &&
								"No matching runs in this window. "}
							{history.data.scanned_seals}{" "}
							{history.data.scanned_seals === 1 ? "seal" : "seals"} checked this
							page. {next ? "Older seals remain." : "End of retained seals."}{" "}
							This is not submission status. Check a revision separately.
						</p>
					)}
					{next && (
						<Button
							variant="outline"
							className="min-h-11"
							disabled={history.isFetching}
							onClick={() => {
								forget();
								focus.current = "history-window";
								setRequest({ ...request, prior: windows });
							}}
						>
							Load older
						</Button>
					)}
				</section>
			)}
			<Card className="bg-card">
				<form
					className="space-y-4 p-4"
					autoComplete="off"
					onSubmit={(e) => {
						e.preventDefault();
						if (
							!Object.values(revision).every(publicLabel) ||
							status.isFetching
						)
							return;
						forget();
						focus.current = "revision-result";
						setLookup(++sequence.current);
					}}
				>
					<div className="flex flex-wrap items-center justify-between gap-3">
						<h3 className="text-lg font-semibold">Revision status</h3>
						{declaration && (
							<Button
								type="button"
								variant="outline"
								onClick={() => {
									revise({
										suite: declaration.suite,
										scenario: declaration.scenario,
										arm: candidate,
										build,
									});
									document.getElementById("revision-build")?.focus();
								}}
							>
								Use history labels
							</Button>
						)}
					</div>
					<p className="text-muted-foreground">
						No baseline needed. Check the latest started report for these four
						exact labels. A newer uploading retry takes precedence over an older
						seal.
					</p>
					<div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
						{(Object.keys(labels) as (keyof Revision)[]).map((key) => (
							<Field
								key={key}
								id={`revision-${key}`}
								label={labels[key]}
								value={revision[key]}
								change={(value) => revise({ ...revision, [key]: value })}
							/>
						))}
					</div>
					<Button
						type="submit"
						variant="outline"
						className="min-h-11"
						disabled={
							!Object.values(revision).every(publicLabel) || status.isFetching
						}
					>
						Check revision
					</Button>
				</form>
				{lookup !== undefined && (
					<section className="space-y-2 border-t p-4">
						<h4 id="revision-result" className={heading} tabIndex={-1}>
							Latest declaration
						</h4>
						{status.isFetching && (
							<p role="status">Checking recording status…</p>
						)}
						{status.isError && (
							<>
								<p>
									Indeterminate. This check did not establish whether a report
									exists.
								</p>
								<LoadError
									error={status.error}
									retry={() => {
										focus.current = "revision-result";
										void status.refetch();
									}}
								/>
							</>
						)}
						{result && (
							<>
								<p className="font-mono">
									{revision.suite} / {revision.scenario} · {revision.arm} /{" "}
									{revision.build}
								</p>
								{result.status === "no_match" ? (
									<p role="status">
										No match. No retained declaration has these exact labels.
									</p>
								) : (
									<>
										<div
											className="flex flex-wrap items-center gap-2"
											role="status"
										>
											<RecordingStatus state={result.status} />
											{result.run.arm_planned
												? "Arm has planned trials"
												: "No planned trials for this arm"}
										</div>
										<p>
											Created <RecordedAt time={result.run.created_at} />
											{result.run.sealed_at && (
												<>
													{" "}
													· Sealed <RecordedAt time={result.run.sealed_at} />
												</>
											)}
										</p>
										<p>
											{result.status === "uploading"
												? "Not sealed. An earlier seal does not complete this upload."
												: result.status === "sealed_partial"
													? "Some planned trials in the run have no outcome."
													: "All planned trials in the run have outcomes. These may include failures, exclusions and unavailable results."}
										</p>
										<Link
											className={historyLink}
											id={`revision-${result.run.run_id}`}
											to="/evaluations/external/$runId"
											params={{ runId: result.run.run_id }}
											onClick={() => {
												if (entry)
													remember({
														entry,
														focus: `revision-${result.run.run_id}`,
														kind: "revision",
														revision,
													});
											}}
										>
											Open run {result.run.run_id}
										</Link>
									</>
								)}
							</>
						)}
					</section>
				)}
			</Card>
		</>
	);
}
