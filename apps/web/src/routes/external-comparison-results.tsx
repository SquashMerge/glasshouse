import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { compareExternalRuns } from "../lib/api";
import type { ComparisonRequest, Selection } from "../lib/external-comparison";
import { Coverage } from "./external-comparison-coverage";
import {
	Attempts,
	Groups,
	type Level,
	titles,
} from "./external-comparison-detail";
import { ComparisonPages, firstPage } from "./external-comparison-pages";
import {
	isEvidenceUnavailable,
	LoadError,
	type Scope,
} from "./external-results";

export function Results({
	scope,
	selection,
	edit,
	levels,
	setLevels,
	remember,
	onUnavailable,
	restoreFocus,
	backToOverview,
}: {
	scope: Scope;
	selection: Selection;
	edit: (refreshPicker: boolean) => void;
	levels: Level[];
	setLevels: (levels: Level[]) => void;
	remember: () => void;
	onUnavailable: () => void;
	restoreFocus: boolean;
	backToOverview?: () => void;
}) {
	const { filter, trail } = levels.at(-1)!;
	const [keepCoverage, setKeepCoverage] = useState(false);
	// A return from telemetry mounts a new visit. Re-read its evidence before
	// rendering or focusing a link, even if the departed query has not been GC'd.
	const visit = useId();
	const parents = levels.slice(0, -1);
	const request: ComparisonRequest =
		filter.view === "evidence"
			? { ...selection, ...filter }
			: { ...selection, ...filter, limit: 6, cursor: trail.cursors.at(-1) };
	const result = useQuery({
		gcTime: 0,
		retry: false,
		staleTime: Infinity,
		queryKey: [...scope, "compare", visit, request],
		queryFn: ({ signal }) => compareExternalRuns(scope[3], request, signal),
		// Only whole-arm figures survive a page transition within this fixed selection.
		placeholderData: keepCoverage ? keepPreviousData : undefined,
	});
	const data = result.isPlaceholderData ? undefined : result.data;
	const unavailable = isEvidenceUnavailable(result.error);
	const refreshPicker = useRef(false);
	useEffect(() => {
		if (!unavailable) return;
		refreshPicker.current = true;
		onUnavailable();
	}, [unavailable, onUnavailable]);
	const next = data?.next_cursor;
	const title = useRef<HTMLHeadingElement>(null);
	const detail = useRef<HTMLDivElement>(null);
	const focus = useRef(restoreFocus ? "jump" : "title");
	useEffect(() => {
		if (focus.current === "title") {
			title.current?.focus();
			focus.current = "";
		} else if (focus.current && (data || result.error)) {
			const link =
				focus.current === "jump" ? detail.current?.querySelector("a") : null;
			(link ?? detail.current)?.focus();
			focus.current = "";
		}
	}, [data, result.error]);
	function move(next: Level[]) {
		focus.current = "detail";
		setKeepCoverage(!!data && !result.isError);
		setLevels(next);
	}
	return (
		<section className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h3
					className="rounded-sm text-lg font-semibold focus-visible:ring-2 focus-visible:ring-ring"
					tabIndex={-1}
					ref={title}
				>
					Whole-arm coverage · {selection.metric}
				</h3>
				<div className="flex flex-wrap gap-2">
					{backToOverview && !unavailable && (
						<Button variant="outline" onClick={backToOverview}>
							Back to all metrics
						</Button>
					)}
					<Button
						variant="outline"
						onClick={() => edit(unavailable || refreshPicker.current)}
					>
						Edit selection
					</Button>
				</div>
			</div>
			{result.data && !result.isError && <Coverage data={result.data} />}
			<div
				className="space-y-4 rounded-lg pt-2 focus-visible:ring-2 focus-visible:ring-ring"
				tabIndex={-1}
				ref={detail}
			>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<nav
						aria-label="Comparison detail"
						className="flex flex-wrap items-center gap-2"
					>
						{parents.map(({ filter }, i) => (
							<Button
								key={filter.view}
								variant="link"
								className="px-1"
								onClick={() => move(levels.slice(0, i + 1))}
							>
								{titles[filter.view]}
							</Button>
						))}
						<h4 className="text-lg font-semibold">{titles[filter.view]}</h4>
					</nav>
					{filter.view !== "evidence" && !result.isError && (
						<ComparisonPages
							label={filter.view}
							trail={trail}
							next={next}
							loading={!data}
							change={(trail) => move([...parents, { filter, trail }])}
						/>
					)}
				</div>
				{"category" in filter && (
					<p className="text-muted-foreground">
						Category: {filter.category}
						{filter.view === "trials" && ` · Item: ${filter.item_key}`} · Any
						arm can match. Each keeps its own category.
					</p>
				)}
				{result.isError ? (
					<LoadError
						error={result.error}
						retry={() => {
							focus.current = "detail";
							setKeepCoverage(false);
							void result.refetch();
						}}
					/>
				) : !data ? (
					filter.view === "evidence" && <p role="status">Loading attempts…</p>
				) : filter.view === "evidence" ? (
					<Attempts
						trial={data.evidence!.trial}
						target={filter.target}
						choose={(target) =>
							move([
								...parents,
								{ filter: { view: "evidence", target }, trail: firstPage },
							])
						}
						remember={remember}
					/>
				) : (
					<Groups
						data={data}
						filter={filter}
						open={(next) =>
							move([...levels, { filter: next, trail: firstPage }])
						}
					/>
				)}
			</div>
		</section>
	);
}
