import { useInfiniteQuery } from "@tanstack/react-query";
import { listTraceScores } from "../lib/api";
import { Button } from "./ui/button";
import { Card } from "./ui/card";

export function TraceScores({
	projectId,
	traceId,
}: {
	projectId: string;
	traceId: string;
}) {
	const scores = useInfiniteQuery({
		queryKey: ["trace-scores", projectId, traceId],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam, signal }) =>
			listTraceScores(
				{ project_id: projectId, trace_id: traceId, cursor: pageParam },
				signal,
			),
		getNextPageParam: (page) => page.next_cursor,
		gcTime: 0,
		retry: false,
	});
	const items = scores.data?.pages.flatMap((page) => page.items) ?? [];
	return (
		<Card
			role="region"
			aria-labelledby="trace-scores-heading"
			className="min-w-0 space-y-3 bg-card p-4 text-sm"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h2 id="trace-scores-heading" className="text-lg font-semibold">
						API scores
					</h2>
					<p className="text-muted-foreground">
						Reported by external evaluators, not verified by Glasshouse.
					</p>
				</div>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={scores.isFetching}
					onClick={() => void scores.refetch()}
				>
					{scores.isError ? "Retry scores" : "Refresh scores"}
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
					No API scores yet for this trace or its Observations.
				</p>
			) : (
				<ul className="divide-y border-t">
					{items.map((score) => (
						<li
							key={score.id}
							className="grid min-w-0 gap-2 pt-3 pb-3 last:pb-0 [overflow-wrap:anywhere] md:grid-cols-3 md:items-start md:gap-4"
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
							<div>
								{score.target.type === "trace" ? (
									"Trace"
								) : (
									<>
										Observation{" "}
										<code className="text-xs">
											{score.target.observation_id}
										</code>
									</>
								)}
							</div>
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
		</Card>
	);
}
