import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	type Ref,
} from "react";
import { LuArrowRight, LuChevronDown, LuRefreshCw, LuX } from "react-icons/lu";
import { listTraceScores } from "../lib/api";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { DialogContent, DialogOverlay } from "./ui/dialog";

function traceScoresKey(
	projectId: string,
	traceId: string,
	observationId?: string,
	traceOnly = false,
) {
	return [
		"trace-scores",
		projectId,
		traceId,
		traceOnly ? "trace" : (observationId ?? "all"),
	] as const;
}

export type ScoreLookup = {
	scoreId: string;
	status: "loading" | "unavailable" | "error";
};

type ViewObservation = (observationId: string, scoreId: string) => void;

type ScoreScope = {
	projectId: string;
	traceId: string;
	onRefreshPresence: () => void;
};

export function TraceOnlyScores(props: ScoreScope) {
	return (
		<section
			aria-label="Trace external scores"
			className="max-h-72 overflow-y-auto overscroll-contain border-t pt-2 [overflow-wrap:anywhere]"
		>
			<ScoreResults {...props} traceOnly />
		</section>
	);
}

export function ObservationScores({
	expanded,
	onExpandedChange,
	triggerRef,
	...props
}: ScoreScope & {
	observationId: string;
	hasScores: boolean;
	expanded: boolean;
	onExpandedChange: (open: boolean) => void;
	triggerRef: Ref<HTMLButtonElement>;
}) {
	const label = useId();
	const content = useId();
	return (
		<section
			className="grid grid-cols-[minmax(0,1fr)_auto_2rem] items-center gap-x-1 border-t px-3 py-1 sm:px-4"
			aria-labelledby={label}
		>
			<label
				htmlFor={label}
				className="col-start-1 row-start-1 flex min-h-11 cursor-pointer items-center pl-1 text-xs font-medium sm:pl-2 sm:text-sm"
			>
				<span>External scores</span>
			</label>
			<Button
				ref={triggerRef}
				id={label}
				type="button"
				variant="ghost"
				size="icon"
				className="col-start-3 row-start-1 min-h-11 w-8!"
				aria-label="External scores for this observation"
				aria-expanded={expanded}
				aria-controls={content}
				onClick={() => onExpandedChange(!expanded)}
			>
				<LuChevronDown
					aria-hidden="true"
					className={cn(
						"size-4 text-muted-foreground",
						expanded && "rotate-180",
					)}
				/>
			</Button>
			{expanded ? (
				<ScoreResults {...props} observationContentId={content} />
			) : (
				<div id={content} hidden />
			)}
		</section>
	);
}

type TraceScoreProps = ScoreScope & {
	onDismiss: () => void;
	observationName: (id: string) => string | undefined;
	onViewObservation?: ViewObservation;
	lookup: ScoreLookup | null;
};

export function TraceScores({ onDismiss, ...props }: TraceScoreProps) {
	const title = useId();
	return (
		<DialogOverlay
			restoreFocus={false}
			onEscape={onDismiss}
			onClick={(event) => {
				if (event.target === event.currentTarget) onDismiss();
			}}
		>
			<DialogContent
				role="dialog"
				aria-modal="true"
				aria-labelledby={title}
				className="flex max-h-[min(80dvh,40rem)]! max-w-2xl flex-col overflow-hidden! bg-card! p-0!"
			>
				<div className="flex items-center justify-between gap-3 px-4 pt-3 sm:px-6">
					<h2 id={title} className="text-lg font-semibold">
						External scores
					</h2>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label="Close external scores"
						onClick={onDismiss}
					>
						<LuX className="size-4" aria-hidden="true" />
					</Button>
				</div>
				<div className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-6">
					<ScoreResults {...props} />
				</div>
			</DialogContent>
		</DialogOverlay>
	);
}

function ObservationTarget({
	observationId,
	name,
	scoreId,
	status,
	onView,
}: {
	observationId: string;
	name?: string;
	scoreId: string;
	status?: ScoreLookup["status"];
	onView?: ViewObservation;
}) {
	const targetId = useId();
	const label =
		status === "error" || status === "unavailable"
			? "Retry observation"
			: "Open span";
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs sm:row-span-2 sm:justify-end">
			<span className="sr-only" id={targetId}>
				Observation {observationId}
			</span>
			{name && (
				<span
					className="min-w-0 flex-1 truncate text-muted-foreground sm:text-right"
					title={name}
				>
					{name}
				</span>
			)}
			{onView && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="min-h-11 px-2!"
					aria-label={name ? `${label}: ${name}` : label}
					aria-describedby={targetId}
					aria-disabled={status === "loading"}
					onClick={() => {
						if (status !== "loading") onView(observationId, scoreId);
					}}
				>
					{label}
					<LuArrowRight aria-hidden="true" className="size-4" />
				</Button>
			)}
			{status === "loading" && <span role="status">Loading observation…</span>}
			{(!onView || status === "unavailable") && (
				<span className="text-muted-foreground" role="status">
					Observation unavailable. Telemetry may have expired.
				</span>
			)}
			{status === "error" && (
				<span role="alert" className="text-destructive">
					Could not load observation.
				</span>
			)}
		</div>
	);
}

function ScoreResults({
	projectId,
	traceId,
	traceOnly = false,
	onRefreshPresence,
	observationId,
	observationContentId,
	hasScores = false,
	observationName,
	onViewObservation,
	lookup,
}: ScoreScope & {
	traceOnly?: boolean;
	observationId?: string;
	observationContentId?: string;
	hasScores?: boolean;
	observationName?: TraceScoreProps["observationName"];
	onViewObservation?: ViewObservation;
	lookup?: ScoreLookup | null;
}) {
	const queryClient = useQueryClient();
	const scores = useInfiniteQuery({
		queryKey: traceScoresKey(projectId, traceId, observationId, traceOnly),
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam, signal }) =>
			listTraceScores(
				{
					project_id: projectId,
					trace_id: traceId,
					...(traceOnly && { target_type: "trace" }),
					observation_id: observationId,
					cursor: pageParam,
				},
				signal,
			),
		getNextPageParam: (page) => page.next_cursor,
		gcTime: 0,
		retry: false,
	});
	const items = scores.data?.pages.flatMap((page) => page.items) ?? [];
	const { isFetching, refetch } = scores;
	const empty = scores.isSuccess && items.length === 0;
	const wasMarked = useRef(hasScores);
	useEffect(() => {
		// A manual read can predate the first marker, even if it finishes later.
		if (isFetching) return;
		const newlyMarked = hasScores && !wasMarked.current;
		wasMarked.current = hasScores;
		if (newlyMarked && empty) void refetch();
	}, [hasScores, isFetching, empty, refetch]);

	const canLoadMore = !scores.isFetching && !scores.isError;
	const list = useRef<HTMLUListElement>(null);
	const refresh = useRef<HTMLButtonElement>(null);
	const nextRow = useRef<number | null>(null);
	useLayoutEffect(() => {
		// The last page removes its trigger. Keep keyboard focus in the results.
		if (scores.isFetching || nextRow.current === null) return;
		const row = list.current?.children.item(nextRow.current);
		nextRow.current = null;
		if (row instanceof HTMLElement) row.focus();
		else refresh.current?.focus();
	}, [scores.isFetching, scores.isError, items.length]);
	const removedFocus = useRef<Element | null>(null);
	const trackRow = useCallback((row: HTMLLIElement | null) => {
		if (!row) return;
		return () => {
			// Snapshot before removal: Chromium can fire blur while the row is still connected.
			const active = document.activeElement;
			if (row.contains(active)) removedFocus.current = active;
		};
	}, []);
	useLayoutEffect(() => {
		const removed = removedFocus.current;
		removedFocus.current = null;
		if (!removed || removed.isConnected) return;
		const active = document.activeElement;
		if (active === document.body || active === document.documentElement)
			refresh.current?.focus();
	}, [scores.data]);
	const view: ViewObservation | undefined =
		onViewObservation &&
		((targetId, scoreId) => {
			// An already open inspector may predate a newly submitted score.
			void queryClient.refetchQueries({
				queryKey: traceScoresKey(projectId, traceId, targetId),
				type: "active",
				exact: true,
			});
			onViewObservation(targetId, scoreId);
		});
	const refreshButton = (
		<Button
			ref={refresh}
			type="button"
			variant="ghost"
			size="sm"
			className={cn(
				"min-h-9 px-2!",
				observationContentId &&
					"col-start-2 row-start-1 text-muted-foreground max-sm:gap-1.5 max-sm:px-1.5!",
			)}
			aria-disabled={scores.isFetching || lookup?.status === "loading"}
			onClick={() => {
				if (scores.isFetching || lookup?.status === "loading") return;
				onRefreshPresence();
				void (scores.isFetchNextPageError
					? scores.fetchNextPage()
					: scores.refetch());
			}}
		>
			<LuRefreshCw aria-hidden="true" className="size-3.5" />
			{scores.isRefetching
				? "Refreshing scores…"
				: scores.isError
					? "Retry scores"
					: "Refresh scores"}
		</Button>
	);
	const results = (
		<div
			id={observationContentId}
			className={cn(
				"min-w-0 space-y-2 text-sm",
				observationContentId && "col-span-full pb-3",
			)}
		>
			{!observationContentId && (
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
					<p>Reported by external evaluators, not verified by Glasshouse.</p>
					{refreshButton}
				</div>
			)}
			{scores.isError && (
				<p role="alert" className="text-destructive">
					Could not load external scores.
					{items.length > 0 && " Showing previously loaded scores."}
				</p>
			)}
			{scores.isPending && <p role="status">Loading external scores…</p>}
			{empty && !isFetching && (
				<p className="text-muted-foreground">
					{observationId
						? "No external scores yet for this observation."
						: traceOnly
							? "No external scores yet for this trace."
							: "No external scores yet for this trace or its observations."}
				</p>
			)}
			{items.length > 0 && (
				<ul ref={list} className="divide-y border-t">
					{items.map((score) => (
						<li
							key={score.id}
							ref={trackRow}
							tabIndex={-1}
							className={cn(
								"grid min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 py-3 last:pb-0 focus-visible:outline-2 focus-visible:outline-ring [overflow-wrap:anywhere]",
								!observationId &&
									!traceOnly &&
									"sm:grid-cols-[minmax(0,1fr)_42%]",
							)}
						>
							<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
								<strong className="font-semibold">{score.name}</strong>
								<span className="rounded bg-muted px-2 py-0.5 font-mono tabular-nums">
									{String(score.value.value)}
								</span>
								<span className="text-xs text-muted-foreground">
									{score.value.type}
								</span>
							</div>
							{!observationId &&
								!traceOnly &&
								(score.target.type === "trace" ? (
									<span className="pr-2 text-xs text-muted-foreground sm:row-span-2 sm:text-right">
										Trace
									</span>
								) : (
									<ObservationTarget
										observationId={score.target.observation_id}
										name={observationName?.(score.target.observation_id)}
										scoreId={score.id}
										status={
											lookup?.scoreId === score.id ? lookup.status : undefined
										}
										onView={view}
									/>
								))}
							<div className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted-foreground">
								<span>
									{score.evaluator.name} · {score.evaluator.version}
								</span>
								<details className="min-w-0">
									<summary className="cursor-pointer rounded-sm py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
										Provenance
									</summary>
									{!observationId && score.target.type === "observation" && (
										<div>
											Observation <code>{score.target.observation_id}</code>
										</div>
									)}
									<div>
										Writer <code>{score.writer_id}</code>
									</div>
									<time dateTime={score.created_at}>{score.created_at}</time>
								</details>
							</div>
						</li>
					))}
				</ul>
			)}
			{scores.hasNextPage && !scores.isFetchNextPageError && (
				<Button
					type="button"
					variant="outline"
					size="sm"
					aria-disabled={!canLoadMore}
					onBlur={(event) => {
						if (event.relatedTarget) nextRow.current = null;
					}}
					onClick={(event) => {
						if (!canLoadMore) return;
						if (document.activeElement === event.currentTarget)
							nextRow.current = items.length;
						void scores.fetchNextPage();
					}}
				>
					{scores.isFetchingNextPage ? "Loading scores…" : "Load more scores"}
				</Button>
			)}
		</div>
	);
	return observationContentId ? (
		<>
			{refreshButton}
			{results}
		</>
	) : (
		results
	);
}
