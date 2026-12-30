import * as React from "react";
import {
	LuChevronDown,
	LuClipboard,
	LuCode,
	LuListChecks,
	LuRefreshCw,
} from "react-icons/lu";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { copyText } from "../lib/clipboard";
import { cn } from "../lib/utils";
import { createTraceTimeline, parseClickHouseUtc } from "../lib/trace-timeline";
import type { CanonicalObservation } from "../lib/trace-model";
import { getTraceDetail } from "../lib/api";
import { UsageSummary, useEvidenceRead } from "./UsageEvidence";

export interface TraceHeaderProps {
	traceId: string;
	usageProjectId?: string | null;
	observations: readonly CanonicalObservation[];
	trace?: unknown;
	recordingStatus?: "recording" | "complete";
	streamControl?: React.ReactNode;
	onRefresh?: () => void;
	actions?: React.ReactNode;
	traceScores?: React.ReactNode;
}

function formatDuration(milliseconds: number | null): string {
	if (milliseconds === null) return "Timing unavailable";
	if (milliseconds < 1_000) return `${milliseconds} ms`;
	return `${(milliseconds / 1_000).toFixed(milliseconds >= 10_000 ? 1 : 2)} s`;
}

function formatStart(milliseconds: number | null): {
	local: string;
	utc: string;
} {
	if (milliseconds === null)
		return { local: "Start time unavailable", utc: "" };
	const date = new Date(milliseconds);
	return {
		local: date.toLocaleString(),
		utc: date.toISOString(),
	};
}

function objectValue(value: unknown, key: string): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return (value as Record<string, unknown>)[key];
}

function telemetryValue(value: unknown): string | null {
	if (typeof value === "string" && value) return value;
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return null;
	for (const key of ["stringValue", "value", "name"]) {
		const candidate = objectValue(value, key);
		if (typeof candidate === "string" && candidate) return candidate;
	}
	return null;
}

function metadataAttribute(
	observation: CanonicalObservation | undefined,
	key: string,
): string | null {
	if (!observation || typeof observation.metadata !== "string") return null;
	try {
		const metadata: unknown = JSON.parse(observation.metadata);
		const attributes = Array.isArray(metadata)
			? metadata
			: (objectValue(metadata, "attributes") ??
				objectValue(objectValue(metadata, "resource"), "attributes"));
		if (!Array.isArray(attributes)) return null;
		const attribute = attributes.find(
			(item) => objectValue(item, "key") === key,
		);
		return telemetryValue(objectValue(attribute, "value"));
	} catch {
		return null;
	}
}

function traceField(trace: unknown, key: string): string | null {
	const value = objectValue(trace, key);
	return typeof value === "string" && value ? value : null;
}

function observationField(
	observation: CanonicalObservation | undefined,
	key: string,
): string | null {
	const value = objectValue(observation, key);
	return typeof value === "string" && value ? value : null;
}

export function TraceHeader({
	traceId,
	usageProjectId,
	observations,
	trace,
	recordingStatus = "recording",
	streamControl,
	onRefresh,
	actions,
	traceScores,
}: TraceHeaderProps) {
	const usageId = React.useId();
	const usage = useEvidenceRead(usageProjectId, async (signal) => {
		if (!usageProjectId) throw new Error();
		const page = await getTraceDetail(
			traceId,
			{ project_id: usageProjectId },
			signal,
		);
		if (
			page.trace.project_id !== usageProjectId ||
			page.trace.trace_id !== traceId ||
			page.trace_usage?.scope !== "retained_trace" ||
			page.trace_usage.schema_version !== 1
		)
			throw new Error();
		return page.trace_usage;
	});
	const [scoresOpen, setScoresOpen] = React.useState(false);
	const scoresId = React.useId();
	const [rawOpen, setRawOpen] = React.useState(false);
	const [copyState, setCopyState] = React.useState<
		"idle" | "copied" | "failed" | "copied raw JSON" | "failed to copy raw JSON"
	>("idle");
	const traceStart = objectValue(trace, "start_time");
	const traceDuration = objectValue(trace, "duration_ms");
	// Observation-only snapshots need an estimate. An explicit null duration
	// means the Trace has no known end, not that a child finished it.
	const fallback = React.useMemo(
		() =>
			traceStart === undefined || traceDuration === undefined
				? createTraceTimeline(observations)
				: null,
		[traceStart, traceDuration, observations],
	);
	const root =
		observations.find((observation) => !observation.parent_observation_id) ??
		observations[0];
	const errorCount = observations.filter(
		(observation) => observation.status === "error",
	).length;
	const status =
		traceField(trace, "status") ?? (errorCount > 0 ? "error" : "ok");
	const start = formatStart(
		traceStart === undefined
			? (fallback?.startMs ?? null)
			: parseClickHouseUtc(traceStart),
	);
	const duration =
		traceDuration === undefined
			? (fallback?.durationMs ?? null)
			: typeof traceDuration === "number" &&
					Number.isFinite(traceDuration) &&
					traceDuration >= 0
				? traceDuration
				: null;
	const rawPayload = React.useMemo(
		() => ({ trace, observations }),
		[trace, observations],
	);
	const traceName =
		traceField(trace, "name") ??
		(typeof root?.name === "string" && root.name ? root.name : "Unnamed trace");
	const rootService =
		traceField(trace, "root_service") ??
		traceField(trace, "service_name") ??
		observationField(root, "service_name") ??
		observationField(root, "service") ??
		metadataAttribute(root, "service.name") ??
		"—";

	async function copyTraceId() {
		const result = await copyText(traceId);
		setCopyState(result.ok ? "copied" : "failed");
	}

	async function copyRawJson() {
		const result = await copyText(JSON.stringify(rawPayload, null, 2));
		setCopyState(result.ok ? "copied raw JSON" : "failed to copy raw JSON");
	}

	return (
		<section
			className="space-y-2 rounded-lg border bg-card p-3 sm:space-y-3 sm:p-4"
			data-testid="trace-header"
		>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:gap-3">
				<div className="flex min-h-6 items-center gap-2 text-xs font-medium text-muted-foreground">
					Trace
					{traceScores && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="h-6! gap-1! px-1!"
							aria-label="Trace external scores"
							aria-controls={scoresId}
							aria-expanded={scoresOpen}
							onClick={() => setScoresOpen((open) => !open)}
						>
							<LuListChecks aria-hidden="true" className="size-3.5" />
							External scores
							<LuChevronDown
								aria-hidden="true"
								className={cn("size-3", scoresOpen && "rotate-180")}
							/>
						</Button>
					)}
				</div>
				{(streamControl || onRefresh) && (
					<div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 max-sm:[&>button]:gap-1 max-sm:[&>button]:px-2">
						{streamControl}
						{onRefresh && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={onRefresh}
								data-testid="refresh-trace"
							>
								<LuRefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
								Refresh
							</Button>
						)}
					</div>
				)}
			</div>
			<div className="flex flex-wrap items-end justify-between gap-x-2 gap-y-1 sm:gap-3">
				<div className="min-w-0 space-y-1">
					<h1
						className="truncate text-lg font-semibold"
						data-testid="trace-name"
					>
						{traceName}
					</h1>
					<div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
						<code
							className="truncate font-mono"
							title={traceId}
							data-testid="trace-id"
						>
							{traceId}
						</code>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="h-7 w-7"
							aria-label="Copy trace ID"
							title="Copy trace ID"
							onClick={copyTraceId}
							data-testid="copy-trace-id"
						>
							<LuClipboard className="h-3.5 w-3.5" aria-hidden="true" />
						</Button>
						{usageProjectId && (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="h-7! gap-1! px-1!"
								aria-controls={usageId}
								aria-expanded={usage.started}
								onClick={usage.started ? usage.reset : usage.read}
							>
								Token usage
								<LuChevronDown
									aria-hidden="true"
									className={cn("size-3", usage.started && "rotate-180")}
								/>
							</Button>
						)}
						<span className="sr-only" aria-live="polite">
							{copyState === "copied"
								? "Trace ID copied"
								: copyState === "copied raw JSON"
									? "Raw JSON copied"
									: copyState === "failed"
										? "Unable to copy trace ID"
										: copyState === "failed to copy raw JSON"
											? "Unable to copy raw JSON"
											: ""}
						</span>
					</div>
				</div>
				<div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1 sm:gap-2 max-sm:[&>button]:gap-1 max-sm:[&>button]:px-2">
					{actions}
					<Button
						type="button"
						variant="outline"
						size="sm"
						aria-expanded={rawOpen}
						onClick={() => setRawOpen((open) => !open)}
						data-testid="open-trace-json"
					>
						<LuCode className="h-3.5 w-3.5" aria-hidden="true" />
						Raw JSON
					</Button>
				</div>
			</div>

			<dl
				className="grid grid-cols-2 gap-2 border-t pt-2 text-xs sm:grid-cols-3 sm:gap-3 sm:pt-3 sm:text-sm lg:grid-cols-6"
				data-testid="trace-summary"
			>
				<div>
					<dt className="text-xs text-muted-foreground">Status</dt>
					<dd
						className="mt-1 flex flex-wrap items-center gap-1 sm:gap-1.5 max-sm:[&>div]:px-1"
						data-testid="trace-summary-status"
					>
						<Badge variant={status === "error" ? "destructive" : "secondary"}>
							{status === "error" ? "Error" : "OK"}
						</Badge>
						<Badge variant="outline" data-testid="trace-recording-status">
							{recordingStatus === "complete" ? "Recorded" : "Recording"}
						</Badge>
						{errorCount > 0 && (
							<span className="text-xs">
								{errorCount} error{errorCount === 1 ? "" : "s"} in loaded
								observations
							</span>
						)}
					</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Duration</dt>
					<dd className="mt-1 font-medium tabular-nums">
						{formatDuration(duration)}
					</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Started</dt>
					<dd className="mt-1 tabular-nums sm:truncate" title={start.utc}>
						{start.local}
					</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Observations</dt>
					<dd className="mt-1 font-medium tabular-nums">
						{observations.length}
					</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Root observation</dt>
					<dd
						className="mt-1 truncate"
						title={typeof root?.name === "string" ? root.name : undefined}
					>
						{typeof root?.name === "string" && root.name ? root.name : "—"}
					</dd>
				</div>
				<div>
					<dt className="text-xs text-muted-foreground">Root service</dt>
					<dd
						className="mt-1 truncate"
						title={rootService}
						data-testid="trace-root-service"
					>
						{rootService}
					</dd>
				</div>
			</dl>
			{usage.started && usageProjectId && (
				<section
					id={usageId}
					aria-label="Whole retained Trace"
					className="space-y-2 border-t pt-3 text-sm"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h2 className="font-semibold">Whole retained Trace</h2>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={usage.pending}
							onClick={usage.read}
						>
							<LuRefreshCw aria-hidden="true" className="size-3.5" />
							{usage.failed || usage.data?.status === "unavailable"
								? "Retry usage"
								: "Refresh usage"}
						</Button>
					</div>
					{usage.pending && <p role="status">Loading token usage…</p>}
					{usage.failed && (
						<p role="alert" className="text-destructive">
							Could not load token usage.
						</p>
					)}
					{usage.data?.status === "unavailable" && (
						<p role="status">
							Usage unavailable: the read budget was exceeded.
						</p>
					)}
					{usage.data?.status === "available" && (
						<UsageSummary usage={usage.data} />
					)}
				</section>
			)}
			{traceScores && (
				<div id={scoresId} hidden={!scoresOpen}>
					{scoresOpen && traceScores}
				</div>
			)}

			{rawOpen && (
				<div className="space-y-2" data-testid="trace-raw-json">
					<div className="flex justify-end">
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={copyRawJson}
							data-testid="copy-trace-json"
						>
							<LuClipboard className="h-3.5 w-3.5" aria-hidden="true" />
							Copy raw JSON
						</Button>
					</div>
					<pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">
						{JSON.stringify(rawPayload, null, 2)}
					</pre>
				</div>
			)}
		</section>
	);
}
