import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Card } from "../components/ui/card";
import { buttonVariants } from "../components/ui/button";
import {
	comparisonFor,
	type HistoryPage,
	type HistoryMetric,
	type HistoryPoint,
} from "../lib/external-history";
import type { Selection } from "../lib/external-comparison";
import { RecordingStatus } from "./external-results";

export const historyLink =
	"rounded-sm text-link underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring";
const format = new Intl.NumberFormat("en", { maximumSignificantDigits: 6 });
function value(point: HistoryPoint) {
	return point.summary?.median ?? point.summary?.rate ?? null;
}
function display(n: number, metric: HistoryMetric) {
	return metric.type === "boolean"
		? `${format.format(n * 100)}%`
		: `${format.format(n)} ${metric.unit}`;
}
export function RecordedAt({ time }: { time: string }) {
	return (
		<time dateTime={time} className="tabular-nums">
			{time.slice(0, -1).replace("T", " ")} UTC
		</time>
	);
}
function Numbers({
	point,
	metric,
}: {
	point: HistoryPoint;
	metric: HistoryMetric;
}) {
	const { coverage: c, denominator, omitted, distinct_items } = point;
	const n = value(point);
	return (
		<div className="space-y-1 tabular-nums">
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<strong className="text-base font-semibold">
					{point.compatibility === "incompatible"
						? "Incompatible"
						: metric.type === "categorical"
							? "Coverage only"
							: n === null
								? "No supplied value"
								: `${metric.type === "boolean" ? "True rate" : "Median"} ${display(n, metric)}`}
				</strong>
				<span>
					{denominator} supplied / {c.planned} planned
				</span>
				{point.summary &&
					point.summary.true_count !== null &&
					denominator > 0 && (
						<span>
							{point.summary.true_count} true ·{" "}
							{denominator - point.summary.true_count} false
						</span>
					)}
			</div>
			{point.compatibility === "incompatible" && (
				<p>
					Different or missing:{" "}
					{point.reasons
						.filter((r) => r !== "partial")
						.map((r) => r.replaceAll("_", " "))
						.join(", ")}
				</p>
			)}
			<p className="text-muted-foreground">
				{c.observed} observed · {c.eligible} eligible · {distinct_items}{" "}
				distinct items
			</p>
			<p className="text-muted-foreground">
				{omitted} omitted · {c.missing} missing · {c.excluded} excluded ·{" "}
				{c.failed} failed · {c.unavailable} unavailable
			</p>
		</div>
	);
}

function Markers({
	metric,
	points,
}: {
	metric: HistoryMetric;
	points: HistoryPoint[];
}) {
	if (metric.type === "categorical")
		return <p>Categorical metric · Coverage only. No numeric series.</p>;
	const markers = points.flatMap((p) => {
		const n = value(p);
		return n === null ? [] : [{ point: p, n, time: Date.parse(p.sealed_at) }];
	});
	if (!markers.length) return <p>No compatible supplied values to plot.</p>;
	const start = markers.at(-1)!.time,
		end = markers[0]!.time;
	const low =
		metric.type === "boolean"
			? 0
			: markers.reduce((min, m) => Math.min(min, m.n), Infinity);
	const high =
		metric.type === "boolean"
			? 1
			: markers.reduce((max, m) => Math.max(max, m.n), -Infinity);
	const position = (x: number, min: number, max: number) =>
		`${min === max ? 50 : 5 + 90 * ((x - min) / (max - min))}%`;
	return (
		<figure className="space-y-3" aria-label="Compatible values by seal time">
			<figcaption className="text-sm font-medium">
				{metric.type === "boolean" ? "True rate" : "Median"} by seal time ·{" "}
				{markers.length} observations
			</figcaption>
			<div
				className="grid grid-cols-[minmax(0,auto)_minmax(55%,1fr)] gap-3"
				aria-hidden="true"
			>
				<div className="flex h-40 flex-col justify-between text-right font-mono text-xs text-muted-foreground">
					{high === low ? (
						<span className="my-auto">{display(high, metric)}</span>
					) : (
						<>
							<span>{display(high, metric)}</span>
							<span>{display(low, metric)}</span>
						</>
					)}
				</div>
				<svg
					className="h-40 w-full rounded-md border bg-background"
					aria-hidden="true"
				>
					{[5, 50, 95].map((y) => (
						<line
							key={y}
							x1="0"
							x2="100%"
							y1={`${y}%`}
							y2={`${y}%`}
							className="stroke-border"
						/>
					))}
					{markers.map(({ point: p, n, time }) => (
						<circle
							key={p.run_id}
							cx={position(time, start, end)}
							cy={position(high - n, 0, high - low)}
							r="5"
							className={
								p.state === "sealed_partial"
									? "fill-background stroke-primary stroke-2"
									: "fill-link stroke-background"
							}
						>
							<title>
								{p.build} · {display(n, metric)} · {p.sealed_at} · {p.run_id}
							</title>
						</circle>
					))}
				</svg>
			</div>
			<div className="flex justify-between gap-4 text-xs text-muted-foreground">
				<RecordedAt time={markers.at(-1)!.point.sealed_at} />
				{start !== end && (
					<span className="text-right">
						<RecordedAt time={markers[0]!.point.sealed_at} />
					</span>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				Solid: complete seal · Ring: partial seal. Each mark is one report.
				Marks can overlap; see each run below.
			</p>
		</figure>
	);
}

type Remember = (
	focus: string,
	cursor?: string,
	compare?: { visit: string; selection: Selection },
) => void;
function Observation({
	page,
	point,
	cursor,
	remember,
}: {
	page: HistoryPage;
	point: HistoryPoint;
	cursor?: string;
	remember: Remember;
}) {
	const [visit] = useState(() =>
		crypto.getRandomValues(new Uint32Array(4)).join("-"),
	);
	const selection = comparisonFor(page, point);
	const { run_id: id, build } = point;
	return (
		<li className="grid grid-cols-1 items-center gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto]">
			<div className="space-y-1">
				<div className="flex flex-wrap items-center gap-2">
					<strong className="font-mono">{build}</strong>
					<RecordingStatus state={point.state} />
				</div>
				{build === page.baseline.build && <p>Same build as baseline</p>}
				<p className="text-xs text-muted-foreground">
					<RecordedAt time={point.sealed_at} />
				</p>
				<p className="font-mono text-xs text-muted-foreground">{id}</p>
			</div>
			<Numbers point={point} metric={page.metric} />
			<div className="flex flex-wrap items-center gap-4 lg:flex-col">
				{selection && (
					<Link
						id={`compare-${id}`}
						className={buttonVariants({
							variant: "outline",
							className: "min-h-11",
						})}
						to="/evaluations/external/compare"
						state={{ historyVisit: visit }}
						onClick={() =>
							remember(`compare-${id}`, cursor, { visit, selection })
						}
					>
						Compare
						<span className="sr-only">
							{" "}
							{build} run {id}
						</span>
					</Link>
				)}
				<Link
					id={`run-${id}`}
					className={historyLink}
					to="/evaluations/external/$runId"
					params={{ runId: id }}
					onClick={() => remember(`run-${id}`, cursor)}
				>
					Open run<span className="sr-only"> {id}</span>
				</Link>
			</div>
		</li>
	);
}

export function HistoryEvidence({
	windows,
	firstCursor,
	remember,
}: {
	windows: HistoryPage[];
	firstCursor?: string;
	remember: Remember;
}) {
	const page = windows[0]!;
	const { baseline: b, metric: m, selector } = page;
	const points = windows.flatMap((w) => w.points);
	return (
		<>
			<Card className="divide-y bg-card">
				<div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-2">
					<div className="space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<h4 className="font-semibold">Pinned baseline</h4>
							<RecordingStatus state={b.state} />
						</div>
						<p className="font-mono">
							{b.arm} / {b.build}
						</p>
						<p className="font-mono text-xs text-muted-foreground">
							{b.run_id}
						</p>
						<p className="text-xs text-muted-foreground">
							<RecordedAt time={b.sealed_at} />
						</p>
					</div>
					<div className="space-y-2">
						<p>
							<strong>
								{m.name} · {m.version}
							</strong>{" "}
							· {m.type} · {m.unit ?? "unitless"} · {m.role} · {m.aggregation} ·{" "}
							{m.direction}
						</p>
						<Numbers point={b} metric={m} />
					</div>
				</div>
				<div className="space-y-3 p-4">
					<h4 className="font-semibold">
						{selector.suite} / {selector.scenario} · {selector.candidate_arm} ·{" "}
						{selector.build ?? "All builds"}
					</h4>
					<Markers metric={m} points={points} />
				</div>
			</Card>
			<p className="text-muted-foreground">
				Only measured trials supplying this metric count toward the summary.
				Omitted scores and missing trials are not zero. Sparse results and
				repeated trials on one item may be misleading. These are whole-arm
				observations, not paired differences.
			</p>
			{points.length > 0 && (
				<Card className="bg-card">
					<ol aria-label="Sealed runs" className="divide-y">
						{windows.map((window, i) =>
							window.points.map((point) => (
								<Observation
									key={point.run_id}
									point={point}
									page={page}
									remember={remember}
									cursor={i ? windows[i - 1]!.next_cursor! : firstCursor}
								/>
							)),
						)}
					</ol>
				</Card>
			)}
		</>
	);
}
