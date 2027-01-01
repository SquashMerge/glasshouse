import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef } from "react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { compareExternalOverview } from "../lib/api";
import type { Overview, OverviewRequest } from "../lib/external-comparison";
import {
	ChangeCounts,
	MetricValue,
	PairedDelta,
} from "./external-comparison-coverage";
import {
	isEvidenceUnavailable,
	LoadError,
	RecordingStatus,
	type Scope,
} from "./external-results";

function ArmCard({ label, arm }: { label: string; arm: Overview["baseline"] }) {
	return (
		<Card className="flex flex-wrap items-start justify-between gap-3 bg-card p-4">
			<div className="min-w-0 space-y-1">
				<h4 className="text-xs font-medium text-muted-foreground">{label}</h4>
				<p className="font-semibold">
					{arm.arm} · <span className="font-mono">{arm.build}</span>
				</p>
				<p className="font-mono text-xs text-muted-foreground">{arm.run_id}</p>
			</div>
			<RecordingStatus state={arm.state} />
		</Card>
	);
}

export function OverviewResults({
	scope,
	request,
	metrics,
	edit,
	open,
}: {
	scope: Scope;
	request: OverviewRequest;
	metrics: readonly string[];
	edit: (refreshPicker: boolean) => void;
	open: (metric: string) => void;
}) {
	const visit = useId();
	const title = useRef<HTMLHeadingElement>(null);
	const refreshPicker = useRef(false);
	const result = useQuery({
		gcTime: 0,
		staleTime: Infinity,
		retry: false,
		queryKey: [...scope, "compare-overview", visit, request, metrics],
		queryFn: ({ signal }) =>
			compareExternalOverview(scope[3], request, metrics, signal),
	});
	const unavailable = isEvidenceUnavailable(result.error);
	useEffect(() => {
		if (unavailable) refreshPicker.current = true;
	}, [unavailable]);
	useEffect(() => {
		title.current?.focus();
	}, []);
	const data = result.data;
	return (
		<section aria-labelledby={visit} className="space-y-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="space-y-1">
					<h3
						id={visit}
						ref={title}
						tabIndex={-1}
						className="w-fit rounded-sm text-lg font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
					>
						All metrics overview
					</h3>
					<p className="text-muted-foreground">
						Available values for both arms and changes across matched trials.
					</p>
				</div>
				<Button
					variant="outline"
					onClick={() => edit(unavailable || refreshPicker.current)}
				>
					Edit selection
				</Button>
			</div>
			{result.isError ? (
				<LoadError
					error={result.error}
					retry={() => {
						title.current?.focus();
						void result.refetch();
					}}
				/>
			) : !data ? (
				<Card className="bg-card p-4">
					<p role="status">Loading all metrics…</p>
				</Card>
			) : (
				<>
					<div className="grid gap-3 md:grid-cols-2">
						<ArmCard label="Baseline" arm={data.baseline} />
						<ArmCard label="Candidate" arm={data.candidate} />
					</div>
					<Card className="divide-y overflow-hidden bg-card tabular-nums">
						<div className="space-y-1 p-4">
							<h4 className="font-semibold">
								{data.metrics.length} declared{" "}
								{data.metrics.length === 1 ? "metric" : "metrics"}
							</h4>
							<p className="text-xs text-muted-foreground">
								Arm values use all supplied measurements. Each paired delta uses
								matched trials only, candidate minus baseline.
							</p>
						</div>
						<table
							role="table"
							aria-label="Metrics comparison"
							className="block w-full table-fixed text-left lg:table"
						>
							<thead
								role="rowgroup"
								className="bg-muted text-xs text-muted-foreground max-lg:sr-only"
							>
								<tr role="row" className="[&>*]:px-4 [&>*]:py-3">
									<th scope="col" className="w-[21%]">
										Metric
									</th>
									<th scope="col" className="w-[19%]">
										Baseline
									</th>
									<th scope="col" className="w-[19%]">
										Candidate
									</th>
									<th scope="col">Matched change</th>
								</tr>
							</thead>
							<tbody
								role="rowgroup"
								className="block divide-y lg:table-row-group"
							>
								{data.metrics.map((row) => (
									<tr
										role="row"
										className="grid grid-cols-2 gap-x-4 gap-y-3 p-4 lg:table-row lg:[&>*]:p-4 lg:[&>*]:align-top"
										key={row.metric}
									>
										<th
											role="rowheader"
											scope="row"
											className="col-span-2 min-w-0 font-semibold"
										>
											<p>{row.metric}</p>
											<Button
												variant="link"
												className="h-auto min-h-8 p-0 text-xs text-link underline"
												aria-label={`View ${row.metric} details`}
												onClick={() => open(row.metric)}
											>
												View details
											</Button>
										</th>
										<td role="cell" className="min-w-0 space-y-1">
											<p
												aria-hidden="true"
												className="text-xs text-muted-foreground lg:hidden"
											>
												Baseline
											</p>
											<MetricValue
												summary={row.baseline}
												unit={row.baseline_unit ?? undefined}
											/>
										</td>
										<td role="cell" className="min-w-0 space-y-1">
											<p
												aria-hidden="true"
												className="text-xs text-muted-foreground lg:hidden"
											>
												Candidate
											</p>
											<MetricValue
												summary={row.candidate}
												unit={row.candidate_unit ?? undefined}
											/>
										</td>
										<td role="cell" className="col-span-2 min-w-0 space-y-1">
											<PairedDelta
												pair={row.comparison}
												unit={row.baseline_unit ?? undefined}
											/>
											{!(
												row.comparison.can_show_headline &&
												row.comparison.delta_unit === "metric_unit"
											) && (
												<p className="text-xs text-muted-foreground">
													{row.comparison.paired}{" "}
													{row.comparison.paired === 1 ? "pair" : "pairs"}
												</p>
											)}
											<ChangeCounts pair={row.comparison} />
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</Card>
				</>
			)}
		</section>
	);
}
