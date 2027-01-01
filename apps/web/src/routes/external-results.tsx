import { useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "@tanstack/react-router";
import { type ReactNode, useContext, useEffect, useState } from "react";
import {
	LuArchive,
	LuArrowLeft,
	LuCircleDashed,
	LuUpload,
} from "react-icons/lu";
import { AuthRevalidationContext } from "../components/AuthGate";
import { useProjectSelection } from "../components/ProjectProvider";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { PageHeader } from "../components/ui/page-header";
import {
	ApiError,
	type ExternalRunSummary,
	getExternalRun,
	listExternalRuns,
	listExternalTrials,
} from "../lib/api";
import { getAuthSession } from "../lib/auth";
import { cn } from "../lib/utils";
import { useHistoryNavigation } from "./external-history-navigation";
import { TrialEvidence } from "./external-trial";

const unavailable = "Evidence unavailable in this project.";
const linkStyle =
	"text-link underline underline-offset-4 rounded-sm focus-visible:ring-2 focus-visible:ring-ring";
const queryOptions = { gcTime: 0, retry: false };
const states = {
	uploading: ["Uploading", LuUpload],
	sealed_partial: ["Sealed partial", LuCircleDashed],
	sealed_complete: ["Sealed complete", LuArchive],
} as const;

export function EvaluationsHeader({
	external = false,
}: {
	external?: boolean;
}) {
	return (
		<div className="flex flex-wrap items-center justify-between gap-4">
			<PageHeader
				title="Evaluations"
				description={
					external ? undefined : "Configured LLM runs against a dataset."
				}
			/>
			<nav
				aria-label="Evaluation mode"
				className="inline-flex rounded-lg border bg-card p-1"
			>
				{(["Managed", "External"] as const).map((mode) => {
					const active = external === (mode === "External");
					return (
						<Link
							key={mode}
							to={mode === "Managed" ? "/evaluations" : "/evaluations/external"}
							activeOptions={{ exact: true }}
							aria-current={active ? "page" : undefined}
							className={buttonVariants({
								variant: "ghost",
								className: active
									? "bg-accent/20 text-link ring-1 ring-accent"
									: "text-muted-foreground",
							})}
						>
							{mode}
						</Link>
					);
				})}
			</nav>
		</div>
	);
}

export function RecordingStatus({
	state,
}: {
	state: ExternalRunSummary["state"];
}) {
	const [label, Icon] = states[state];
	return (
		<Badge
			variant="outline"
			className={cn(
				"w-fit shrink-0 gap-1 whitespace-nowrap bg-secondary px-1.5 font-medium",
				state === "sealed_partial" && "text-primary",
				state === "uploading" && "text-link",
			)}
		>
			<Icon aria-hidden="true" />
			{label}
		</Badge>
	);
}

export function isEvidenceUnavailable(error: unknown) {
	return error instanceof ApiError && [403, 404].includes(error.status);
}

export function LoadError({
	error,
	retry,
}: {
	error: Error;
	retry: () => void;
}) {
	return (
		<Card className="flex flex-wrap items-center gap-4 p-4 text-sm">
			<p role="alert">
				{isEvidenceUnavailable(error)
					? unavailable
					: "Could not load external results."}
			</p>
			<Button type="button" variant="outline" onClick={retry}>
				Retry
			</Button>
		</Card>
	);
}

function usePages(label: "runs" | "trials") {
	const [cursors, setCursors] = useState<string[]>([]);
	return {
		cursor: cursors.at(-1),
		controls: (next: string | null) =>
			(next || cursors.length > 0) && (
				<nav
					aria-label={`${label} pages`}
					className="flex flex-wrap items-center justify-end gap-2 text-sm"
				>
					<span className="mr-auto text-muted-foreground" aria-live="polite">
						Page {cursors.length + 1}
					</span>
					<Button
						variant="outline"
						disabled={!cursors.length}
						onClick={() => setCursors(cursors.slice(0, -1))}
					>
						Previous {label}
					</Button>
					<Button
						variant="outline"
						disabled={!next}
						onClick={() => next && setCursors([...cursors, next])}
					>
						Next {label}
					</Button>
				</nav>
			),
	};
}

export function ExternalResults({
	runId,
	children,
}: {
	runId?: string;
	children?: (scope: Scope) => ReactNode;
}) {
	const suspended = useContext(AuthRevalidationContext);
	const session = getAuthSession();
	const { projects, selectedProjectId, isLoading, error, retry } =
		useProjectSelection();
	const scopeKey =
		session &&
		!suspended &&
		!isLoading &&
		!error &&
		projects.some((p) => p.id === selectedProjectId)
			? `${session.organization_id}:${session.actor_id}:${selectedProjectId}`
			: null;
	// Keep the original scope across revalidation, even while the Project is loading.
	const [openedIn, setOpenedIn] = useState<string | null>(null);
	useEffect(() => {
		if (runId && scopeKey && !openedIn) setOpenedIn(scopeKey);
	}, [runId, scopeKey, openedIn]);
	if (error) return <LoadError error={error} retry={retry} />;
	if (!session || isLoading || suspended)
		return <p role="status">Loading project…</p>;
	if (!selectedProjectId || !scopeKey)
		return <p role="status">Select a project to view external results.</p>;
	if (openedIn && openedIn !== scopeKey)
		return <Navigate to="/evaluations/external" replace />;
	const scope = [
		"external-runs",
		session.organization_id,
		session.actor_id,
		selectedProjectId,
	] as const;
	if (children) return children(scope);
	return runId ? (
		<SelectedRun scope={scope} runId={runId.toLowerCase()} />
	) : (
		<RunList key={scopeKey} scope={scope} />
	);
}

export type Scope = readonly ["external-runs", string, string, string];
function CompareLink() {
	return (
		<Link
			to="/evaluations/external/compare"
			className={buttonVariants({ variant: "outline", className: "min-h-11" })}
		>
			Compare
		</Link>
	);
}
const columns =
	"grid items-center gap-3 px-4 py-3 lg:grid-cols-[minmax(0,2fr)_10rem_minmax(0,1fr)_minmax(0,1fr)]";

function RunList({ scope }: { scope: Scope }) {
	const pages = usePages("runs");
	const runs = useQuery({
		...queryOptions,
		queryKey: [...scope, "list", pages.cursor],
		queryFn: ({ signal }) => listExternalRuns(scope[3], pages.cursor, signal),
	});
	return (
		<section className="space-y-4 text-sm">
			<div className="space-y-1">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h2 className="text-2xl font-semibold">External runs</h2>
					<div className="flex flex-wrap gap-2">
						<CompareLink />
						<Link
							to="/evaluations/external/history"
							className={buttonVariants({
								variant: "outline",
								className: "min-h-11",
							})}
						>
							History
						</Link>
					</div>
				</div>
				<p className="text-muted-foreground">
					Your runner creates these runs and reports evidence to Glasshouse.
					This view is read-only.
				</p>
			</div>
			{runs.isError ? (
				<LoadError error={runs.error} retry={() => void runs.refetch()} />
			) : !runs.data ? (
				<p role="status">Loading external runs…</p>
			) : !runs.data.items.length ? (
				<Card className="space-y-2 bg-card p-6">
					<h3 className="text-lg font-semibold">No external runs yet</h3>
					<p className="text-muted-foreground">
						Report a run for this project through the external evaluation
						results API at <code>/v1/external-evaluation-runs</code>.
					</p>
				</Card>
			) : (
				<>
					<Card className="bg-card">
						<div
							aria-hidden="true"
							className={cn(
								columns,
								"rounded-t-lg border-b bg-muted font-medium text-muted-foreground max-lg:hidden",
							)}
						>
							<span>Runner / run ID</span>
							<span>Recording status</span>
							<span>Coverage</span>
							<span>Created</span>
						</div>
						<ol className="divide-y">
							{runs.data.items.map((run) => (
								<li key={run.id} className={cn(columns, "hover:bg-muted/50")}>
									<Link
										className={cn(linkStyle, "w-fit font-semibold")}
										to="/evaluations/external/$runId"
										params={{ runId: run.id }}
									>
										{run.manifest.runner}
										<span className="mt-1 block font-mono text-xs font-normal text-muted-foreground">
											{run.id}
										</span>
									</Link>
									<div>
										<span className="sr-only">Recording status: </span>
										<RecordingStatus state={run.state} />
									</div>
									<div className="tabular-nums">
										{run.coverage.observed} of {run.coverage.planned} observed
										<span className="block text-xs text-muted-foreground">
											{run.coverage.eligible} eligible
										</span>
									</div>
									<time
										className="text-muted-foreground tabular-nums"
										dateTime={run.created_at}
									>
										<span className="lg:sr-only">Created </span>
										{new Date(run.created_at).toLocaleString()}
									</time>
								</li>
							))}
						</ol>
					</Card>
					{pages.controls(runs.data.next_cursor)}
				</>
			)}
		</section>
	);
}

function SelectedRun({ scope, runId }: { scope: Scope; runId: string }) {
	return (
		<div className="space-y-4 text-sm">
			<Link
				to="/evaluations/external"
				className={cn(linkStyle, "inline-flex items-center gap-2")}
			>
				<LuArrowLeft aria-hidden="true" />
				Back to external runs
			</Link>
			{/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
				runId,
			) ? (
				<RunDetail scope={scope} runId={runId} />
			) : (
				<p role="alert">{unavailable}</p>
			)}
		</div>
	);
}

function RunDetail({ scope, runId }: { scope: Scope; runId: string }) {
	const pages = usePages("trials");
	const detail = useQuery({
		...queryOptions,
		queryKey: [...scope, runId],
		queryFn: ({ signal }) => getExternalRun(scope[3], runId, signal),
	});
	const trials = useQuery({
		...queryOptions,
		queryKey: [...scope, runId, "trials", pages.cursor],
		enabled: detail.isSuccess,
		queryFn: ({ signal }) =>
			listExternalTrials(scope[3], runId, pages.cursor, signal),
	});
	const { forget } = useHistoryNavigation(scope);
	useEffect(() => {
		if (
			isEvidenceUnavailable(detail.error) ||
			isEvidenceUnavailable(trials.error)
		)
			forget();
	}, [detail.error, trials.error, forget]);
	if (detail.isError)
		return (
			<LoadError error={detail.error} retry={() => void detail.refetch()} />
		);
	if (trials.isError)
		return (
			<LoadError error={trials.error} retry={() => void trials.refetch()} />
		);
	if (!detail.data || !trials.data)
		return <p role="status">Loading run and trials…</p>;
	const { manifest } = detail.data;
	const { coverage, state, items, next_cursor } = trials.data;
	return (
		<>
			<div className="space-y-1">
				<div className="flex flex-wrap items-center gap-3">
					<h2 className="text-2xl font-semibold">
						External run · {manifest.runner}
					</h2>
					<RecordingStatus state={state} />
					{state !== "uploading" && <CompareLink />}
				</div>
				<p className="font-mono text-xs text-muted-foreground">{runId}</p>
			</div>
			<Card className="divide-y bg-card">
				<section aria-label="Coverage" className="space-y-2 p-4">
					<h3 className="text-lg font-semibold">Coverage</h3>
					<dl className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
						{Object.entries(coverage).map(([label, value]) => (
							<div key={label}>
								<dt className="text-muted-foreground">
									{label[0]!.toUpperCase() + label.slice(1)}
								</dt>{" "}
								<dd className="font-mono text-lg">{value}</dd>
							</div>
						))}
					</dl>
				</section>
				<section aria-label="Provenance" className="space-y-2 p-4">
					<h3 className="font-semibold">
						Provenance{" "}
						<span className="font-normal text-muted-foreground">
							· Client-reported pins
						</span>
					</h3>
					<dl className="grid grid-cols-2 gap-x-4 gap-y-2 md:grid-cols-3 xl:grid-cols-5">
						{(
							[
								"runner",
								"scorer",
								"model",
								"protocol",
								"revision",
								"host",
								"options",
								"corpus",
								"version",
							] as const
						).map((key) => (
							<div key={key}>
								<dt className="text-xs capitalize text-muted-foreground">
									{key}
								</dt>
								<dd className="font-mono">{manifest[key]}</dd>
							</div>
						))}
						<div>
							<dt className="text-xs text-muted-foreground">Arm / build</dt>
							{manifest.arms.map(({ arm, build }) => (
								<dd key={arm} className="font-mono">
									{arm} / {build}
								</dd>
							))}
						</div>
					</dl>
				</section>
			</Card>
			<section className="space-y-3">
				<div>
					<h3 className="text-lg font-semibold">Trials</h3>
					<p className="text-muted-foreground">
						Only the highest attempt index counts toward coverage. Measured
						trials are eligible.
					</p>
				</div>
				<Card className="divide-y bg-card">
					{items.map((trial) => (
						<TrialEvidence
							key={`${trial.arm}:${trial.item_key}:${trial.trial_index}`}
							trial={trial}
						/>
					))}
				</Card>
				{pages.controls(next_cursor)}
			</section>
		</>
	);
}
