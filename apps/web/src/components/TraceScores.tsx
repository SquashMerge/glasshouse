import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { listTraceScores } from "../lib/api";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Card } from "./ui/card";

function traceScoresKey(
	projectId: string,
	traceId: string,
	observationId?: string,
) {
	return ["trace-scores", projectId, traceId, observationId] as const;
}

export type ScoreLookup = {
	scoreId: string;
	status: "loading" | "unavailable" | "error";
};

type ViewObservation = (
	observationId: string,
	scoreId: string,
	trigger: HTMLButtonElement,
) => void;

function ObservationTarget({
	observationId,
	scoreId,
	status,
	onView,
}: {
	observationId: string;
	scoreId: string;
	status?: ScoreLookup["status"];
	onView?: ViewObservation;
}) {
	const targetId = useId();
	return (
		<div className="flex min-w-0 flex-col items-start gap-1">
			<span id={targetId}>
				Observation <code className="text-xs">{observationId}</code>
			</span>
			{onView && (
				<Button
					type="button"
					variant="link"
					size="sm"
					className="min-h-10 px-0 text-sm"
					aria-describedby={targetId}
					aria-disabled={status === "loading"}
					onClick={(event) => {
						if (status !== "loading")
							onView(observationId, scoreId, event.currentTarget);
					}}
				>
					{status === "error" ? "Retry observation" : "View observation"}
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

export function TraceScores({
	projectId,
	traceId,
	observationId,
	onViewObservation,
	lookup,
}: {
	projectId: string;
	traceId: string;
	observationId?: string;
	onViewObservation?: ViewObservation;
	lookup?: ScoreLookup | null;
}) {
	const headingId = useId();
	const queryClient = useQueryClient();
	const Container = observationId ? "section" : Card;
	const Heading = observationId ? "h3" : "h2";
	const scores = useInfiniteQuery({
		queryKey: traceScoresKey(projectId, traceId, observationId),
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam, signal }) =>
			listTraceScores(
				{
					project_id: projectId,
					trace_id: traceId,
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
	const view: ViewObservation | undefined =
		onViewObservation &&
		((targetId, scoreId, trigger) => {
			// An already open inspector may predate a newly submitted score.
			void queryClient.refetchQueries({
				queryKey: traceScoresKey(projectId, traceId, targetId),
				type: "active",
				exact: true,
			});
			onViewObservation(targetId, scoreId, trigger);
		});
	return (
		<Container
			role="region"
			aria-labelledby={headingId}
			className={cn(
				"min-w-0 space-y-3 bg-card p-4 text-sm",
				observationId && "border-b",
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<Heading
						id={headingId}
						className={cn("font-semibold", !observationId && "text-lg")}
					>
						API scores
						{observationId && (
							<span className="sr-only"> for this observation</span>
						)}
					</Heading>
					{!observationId && (
						<p className="text-muted-foreground">
							Reported by external evaluators, not verified by Glasshouse.
						</p>
					)}
				</div>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={scores.isFetching}
					onClick={() =>
						void (scores.isFetchNextPageError
							? scores.fetchNextPage()
							: scores.refetch())
					}
				>
					{scores.isRefetching
						? "Refreshing scores…"
						: scores.isError
							? "Retry scores"
							: "Refresh scores"}
				</Button>
			</div>
			{scores.isError ? (
				<p role="alert" className="text-destructive">
					Could not load API scores.
				</p>
			) : scores.isPending ? (
				<p role="status">Loading API scores…</p>
			) : !items.length ? (
				<p className="text-muted-foreground">
					{observationId
						? "No API scores yet for this observation."
						: "No API scores yet for this trace or its Observations."}
				</p>
			) : (
				<ul className="divide-y border-t">
					{items.map((score) => (
						<li
							key={score.id}
							className={cn(
								"grid min-w-0 gap-2 py-3 last:pb-0 [overflow-wrap:anywhere]",
								!observationId && "md:grid-cols-3 md:items-start md:gap-4",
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
								(score.target.type === "trace" ? (
									<span>Trace</span>
								) : (
									<ObservationTarget
										observationId={score.target.observation_id}
										scoreId={score.id}
										status={
											lookup?.scoreId === score.id ? lookup.status : undefined
										}
										onView={view}
									/>
								))}
							<div>
								<span>
									{score.evaluator.name} · {score.evaluator.version}
								</span>
								<details className="mt-1 text-xs text-muted-foreground">
									<summary className="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
										Writer and time
									</summary>
									<code className="mt-1 block">{score.writer_id}</code>
									<time dateTime={score.created_at}>{score.created_at}</time>
								</details>
							</div>
						</li>
					))}
				</ul>
			)}
			{!scores.isError && scores.hasNextPage && (
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={scores.isFetching}
					onClick={() => void scores.fetchNextPage()}
				>
					{scores.isFetchingNextPage ? "Loading scores…" : "Load more scores"}
				</Button>
			)}
		</Container>
	);
}
