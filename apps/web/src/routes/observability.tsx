import { useLocation, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { LuActivity, LuListTree } from "react-icons/lu";
import {
	type ColumnDef,
	FilterableTable,
	type FilterFieldDef,
} from "../components/FilterableTable";
import { SseDebugOverlay } from "../components/SseDebugOverlay";
import { SessionUsage } from "../components/SessionUsage";
import { StreamToggle } from "../components/StreamToggle";
import type { TimeRange } from "../components/TimeRangePicker";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../components/ui/tabs";
import { useLiveList } from "../hooks/useLiveList";
import {
	ApiError,
	type ListObservationsParams,
	type ListTracesParams,
	listObservations,
	listTraces,
	type ObservationMetadata,
	type ObservationMetadataInput,
	type ObservationRow,
	type TraceRow,
} from "../lib/api";
import { copyText } from "../lib/clipboard";
import { LogsTab } from "./observability-logs";
import {
	parseObservabilitySearch,
	serializeObservabilitySearch,
} from "../lib/observability-search";

type Tab = "traces" | "spans" | "logs";

declare module "@tanstack/react-router" {
	interface HistoryState {
		observabilityTabFocus?: Tab;
	}
}

const VALID_TABS = new Set<Tab>(["traces", "spans", "logs"]);

export function ObservabilityPage() {
	const navigate = useNavigate();
	const location = useLocation();
	const tabListRef = React.useRef<HTMLDivElement>(null);
	const searchParams = new URLSearchParams(location.searchStr);
	const rawTab = searchParams.get("tab");
	const tab: Tab = VALID_TABS.has(rawTab as Tab) ? (rawTab as Tab) : "traces";
	const focusSelectedTab = location.state.observabilityTabFocus === tab;
	React.useEffect(() => {
		if (!focusSelectedTab) return;
		// Let the router's URL-state update finish before consuming the handoff.
		const timer = window.setTimeout(() => {
			void navigate({
				to: "/observability",
				search: Object.fromEntries(new URLSearchParams(location.searchStr)),
				state: (state) => ({ ...state, observabilityTabFocus: undefined }),
				replace: true,
				resetScroll: false,
			});
		}, 0);
		return () => window.clearTimeout(timer);
	}, [focusSelectedTab, location.searchStr, navigate]);

	function setTab(next: Tab) {
		const nextSearch = Object.fromEntries(searchParams.entries());
		const preserveFocus = tabListRef.current?.contains(document.activeElement);
		return navigate({
			to: "/observability",
			search: { ...nextSearch, tab: next },
			// Preserve focus when the selected tab changes in the URL.
			state: {
				observabilityTabFocus: preserveFocus ? next : undefined,
			},
			resetScroll: false,
		});
	}

	return (
		<div className="space-y-4">
			<Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
				<TabsList ref={tabListRef} aria-label="Observability views">
					<TabsTrigger
						value="traces"
						className="gap-1.5"
						autoFocus={focusSelectedTab && tab === "traces"}
					>
						<LuListTree className="h-3.5 w-3.5" />
						Traces
					</TabsTrigger>
					<TabsTrigger
						value="spans"
						className="gap-1.5"
						autoFocus={focusSelectedTab && tab === "spans"}
					>
						<LuActivity className="h-3.5 w-3.5" />
						Spans
					</TabsTrigger>
					<TabsTrigger
						value="logs"
						autoFocus={focusSelectedTab && tab === "logs"}
					>
						Logs
					</TabsTrigger>
				</TabsList>

				<TabsContent value="traces">
					{tab === "traces" ? <TracesTab /> : null}
				</TabsContent>
				<TabsContent value="spans">
					{tab === "spans" ? <SpansTab /> : null}
				</TabsContent>
				<TabsContent value="logs">
					{tab === "logs" ? <LogsTab /> : null}
				</TabsContent>
			</Tabs>
		</div>
	);
}

const TRACE_COLUMNS: ColumnDef<TraceRow>[] = [
	{
		header: "Time",
		width: "w-[180px]",
		cell: (t) => (
			<span className="font-mono text-xs">
				{new Date(t.start_time).toLocaleString()}
			</span>
		),
	},
	{
		header: "Name",
		width: "w-[180px]",
		cell: (t) => <span className="font-medium">{t.name}</span>,
	},
	{
		header: "Agent",
		width: "w-[160px]",
		className: "text-xs text-muted-foreground",
		cell: (t) => t.agent_id || "—",
	},
	{
		header: "Status",
		width: "w-[100px]",
		cell: (t) => (
			<Badge variant={t.status === "error" ? "destructive" : "success"}>
				{t.status}
			</Badge>
		),
	},
	{
		header: "Duration",
		width: "w-[110px]",
		className: "text-xs",
		cell: (t) => (t.duration_ms !== null ? `${t.duration_ms}ms` : "—"),
	},
	{
		header: "Score",
		width: "w-[180px]",
		className: "text-xs text-muted-foreground",
		cell: (t) => t.scores_summary || "—",
	},
	{
		header: "Input excerpt",
		className: "max-w-md truncate text-xs text-muted-foreground",
		cell: (t) => t.input_text || "—",
	},
];

const TRACE_FILTER_FIELDS: FilterFieldDef[] = [
	{ key: "name", placeholder: "e.g. llm.call or tool.search_db" },
	{ key: "agent_id", placeholder: "e.g. code-reviewer" },
	{ key: "status", placeholder: "ok / error", className: "font-mono" },
	{
		key: "duration",
		placeholder: "e.g. <500 or >1000",
		className: "font-mono",
	},
	{ key: "scores", placeholder: "e.g. input_tokens", className: "font-mono" },
	{ key: "input_text", placeholder: "e.g. recruiter or SQL" },
];

function buildTraceApiParams(filters: Record<string, string>) {
	const out: Omit<
		ListTracesParams,
		"project_id" | "cursor" | "limit" | "offset"
	> = {};
	if (filters.name) out.name = filters.name;
	if (filters.agent_id) out.agent_id = filters.agent_id;
	if (filters.status) out.status = filters.status;
	if (filters.duration) out.duration = filters.duration;
	if (filters.scores) out.scores = filters.scores;
	if (filters.input_text) out.input_text = filters.input_text;
	return out;
}

export interface TraceEvent {
	trace_id: string;
	project_id: string;
	name: string;
	start_time: string;
	end_time?: string | null;
	duration_ms?: number | null;
	status: "ok" | "error";
	user_id?: string;
	session_id?: string;
	agent_id?: string;
	agent_version?: string;
	env?: string;
	tags?: string[];
	input_text?: string;
	output_text?: string;
	scores_summary?: string;
	input_retained_truncated?: boolean;
	output_retained_truncated?: boolean;
	input_excerpt_truncated?: boolean;
	output_excerpt_truncated?: boolean;
}

const PAGE_SIZE = 100;

function useUrlBackedListState(
	prefix: "traces" | "spans",
	filterFields: readonly FilterFieldDef[],
) {
	const location = useLocation();
	const [{ search, resetKey }, setUrlState] = React.useState({
		search: location.searchStr,
		resetKey: 0,
	});
	const restoreSearch = React.useCallback((nextSearch: string) => {
		setUrlState((current) =>
			current.search === nextSearch
				? current
				: { search: nextSearch, resetKey: current.resetKey + 1 },
		);
	}, []);

	React.useEffect(
		() => restoreSearch(location.searchStr),
		[location.searchStr, restoreSearch],
	);
	React.useEffect(() => {
		const onPopState = () => restoreSearch(window.location.search);
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, [restoreSearch]);

	const filterKeys = React.useMemo(
		() => filterFields.map((field) => field.key),
		[filterFields],
	);
	const state = React.useMemo(
		() => parseObservabilitySearch(search, prefix, filterKeys),
		[filterKeys, prefix, search],
	);
	const persist = React.useCallback(
		(filters: Record<string, string>, timeRange: TimeRange) => {
			const next = serializeObservabilitySearch(search, prefix, {
				filters,
				timeRange,
			});
			if (next === search) return;
			window.history.pushState({}, "", `${window.location.pathname}${next}`);
			// A filter's own URL update must keep its input and caret mounted.
			setUrlState((current) => ({ ...current, search: next }));
		},
		[prefix, search],
	);

	return { resetKey, state, persist };
}

function CopyActiveLink() {
	const [message, setMessage] = React.useState("");
	return (
		<span className="inline-flex items-center gap-1">
			<button
				type="button"
				className="rounded-md border border-border px-2 py-1 text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				onClick={() => {
					void copyText(window.location.href).then((result) =>
						setMessage(result.ok ? "Link copied" : "Could not copy link"),
					);
				}}
			>
				Copy link
			</button>
			{message && (
				<span className="text-xs text-muted-foreground" role="status">
					{message}
				</span>
			)}
		</span>
	);
}

function traceKey(row: TraceRow) {
	return row.trace_id;
}

export function TracesTab() {
	const navigate = useNavigate();
	const {
		resetKey: filterResetKey,
		state: urlState,
		persist: persistUrlState,
	} = useUrlBackedListState("traces", TRACE_FILTER_FIELDS);
	const data = useLiveList(
		"traces",
		buildTraceApiParams(urlState.filters),
		urlState.timeRange,
		listTraces,
		traceKey,
	);

	return (
		<>
			<SessionUsage />
			<FilterableTable<TraceRow>
				key={filterResetKey}
				title="Traces"
				headerActions={
					<>
						<StreamToggle sse={data.sse} />
						{data.jumpToLatest && (
							<Button variant="outline" size="sm" onClick={data.jumpToLatest}>
								Jump to latest
							</Button>
						)}
						<CopyActiveLink />
					</>
				}
				noun={{ singular: "trace", plural: "traces" }}
				emptyHint={
					<>
						No traces yet. Send one to <code>/v1/traces</code> to get started.
					</>
				}
				noMatchMessage="No traces match the current filters."
				columns={TRACE_COLUMNS}
				filterFields={TRACE_FILTER_FIELDS}
				initialFilters={urlState.filters}
				initialTimeRange={urlState.timeRange}
				items={data.items}
				total={data.total}
				isLoading={data.isLoading}
				isError={data.isError}
				hasNextPage={data.hasNextPage}
				onLoadMore={data.fetchNextPage}
				onRetry={
					data.isError instanceof ApiError && data.isError.status === 500
						? () => void data.refetch()
						: undefined
				}
				highlightedVersions={data.highlightVersions}
				rowKey={traceKey}
				onFiltersChange={persistUrlState}
				onRowClick={(t) => {
					navigate({
						to: traceDetailPath(t.trace_id),
						params: { id: t.trace_id },
					});
				}}
			/>
			<SseDebugOverlay
				sse={data.sse}
				label="traces"
				projectId={data.projectId}
			/>
		</>
	);
}

const SPAN_COLUMNS: ColumnDef<ObservationRow>[] = [
	{
		header: "Time",
		width: "w-[180px]",
		cell: (o) => (
			<span className="font-mono text-xs">
				{new Date(o.start_time).toLocaleString()}
			</span>
		),
	},
	{
		header: "Type",
		width: "w-[100px]",
		cell: (o) => (
			<Badge
				variant={
					o.type === "tool"
						? "secondary"
						: o.type === "generation"
							? "default"
							: "outline"
				}
			>
				{o.type}
			</Badge>
		),
	},
	{
		header: "Name",
		width: "w-[180px]",
		cell: (o) => <span className="font-medium">{o.name}</span>,
	},
	{
		header: "Trace",
		width: "w-[160px]",
		className: "font-mono text-xs text-muted-foreground",
		cell: (o) => <span title={o.trace_id}>{o.trace_id.slice(0, 16)}…</span>,
	},
	{
		header: "Status",
		width: "w-[100px]",
		cell: (o) => (
			<Badge variant={o.status === "error" ? "destructive" : "success"}>
				{o.status}
			</Badge>
		),
	},
	{
		header: "Duration",
		width: "w-[110px]",
		className: "text-xs",
		cell: (o) => (o.duration_ms !== null ? `${o.duration_ms}ms` : "—"),
	},
	{
		header: "Model",
		width: "w-[160px]",
		className: "text-xs text-muted-foreground",
		cell: (o) => o.model || "—",
	},
	{
		header: "Input excerpt",
		className: "max-w-md truncate text-xs text-muted-foreground",
		cell: (o) => o.input_text || "—",
	},
];

const SPAN_FILTER_FIELDS: FilterFieldDef[] = [
	{
		key: "type",
		placeholder: "span / tool / generation",
		className: "font-mono",
	},
	{ key: "name", placeholder: "e.g. llm.call" },
	{ key: "trace_id", placeholder: "32-char trace id", className: "font-mono" },
	{ key: "status", placeholder: "ok / error", className: "font-mono" },
	{
		key: "duration",
		placeholder: "e.g. <500 or >1000",
		className: "font-mono",
	},
	{ key: "model", placeholder: "e.g. gpt-4o", className: "font-mono" },
	{ key: "input_text", placeholder: "e.g. recruiter or SQL" },
];

function buildSpanApiParams(filters: Record<string, string>) {
	const out: Omit<ListObservationsParams, "project_id" | "cursor" | "offset"> =
		{ limit: PAGE_SIZE };
	if (filters.type) out.type = filters.type;
	if (filters.name) out.name = filters.name;
	if (filters.trace_id) out.trace_id = filters.trace_id;
	if (filters.status) out.status = filters.status;
	if (filters.duration) out.duration = filters.duration;
	if (filters.model) out.model = filters.model;
	if (filters.input_text) out.input_text = filters.input_text;
	return out;
}

function observationKey(row: { trace_id: string; observation_id: string }) {
	return `${row.observation_id}:${row.trace_id}`;
}

export interface ObservationEvent {
	observation_id: string;
	trace_id: string;
	project_id: string;
	parent_observation_id?: string | null;
	type: "span" | "event" | "generation" | "tool";
	name: string;
	start_time: string;
	end_time?: string | null;
	duration_ms?: number | null;
	status: "ok" | "error";
	model?: string | null;
	input_text?: string;
	output_text?: string;
	metadataParsed?: ObservationMetadata | null;
	metadata?: ObservationMetadataInput;
	input_retained_truncated?: boolean;
	output_retained_truncated?: boolean;
	input_excerpt_truncated?: boolean;
	output_excerpt_truncated?: boolean;
	metadata_truncated?: boolean;
}

export function SpansTab() {
	const navigate = useNavigate();
	const {
		resetKey: filterResetKey,
		state: urlState,
		persist: persistUrlState,
	} = useUrlBackedListState("spans", SPAN_FILTER_FIELDS);
	const data = useLiveList(
		"observations",
		buildSpanApiParams(urlState.filters),
		urlState.timeRange,
		listObservations,
		observationKey,
	);

	return (
		<>
			<FilterableTable<ObservationRow>
				key={filterResetKey}
				title="Spans"
				headerActions={
					<>
						<StreamToggle sse={data.sse} />
						{data.jumpToLatest && (
							<Button variant="outline" size="sm" onClick={data.jumpToLatest}>
								Jump to latest
							</Button>
						)}
						<CopyActiveLink />
					</>
				}
				noun={{ singular: "span", plural: "spans" }}
				emptyHint={
					<>
						No spans yet. Send one to <code>/v1/traces</code> to get started.
					</>
				}
				noMatchMessage="No spans match the current filters."
				columns={SPAN_COLUMNS}
				filterFields={SPAN_FILTER_FIELDS}
				initialFilters={urlState.filters}
				initialTimeRange={urlState.timeRange}
				items={data.items}
				total={data.total}
				isLoading={data.isLoading}
				isError={data.isError}
				hasNextPage={data.hasNextPage}
				onLoadMore={data.fetchNextPage}
				onRetry={() => void data.refetch()}
				highlightedVersions={data.highlightVersions}
				rowKey={observationKey}
				onFiltersChange={persistUrlState}
				onRowClick={(o) => {
					navigate({
						to: traceDetailPath(o.trace_id),
						params: { id: o.trace_id },
						search: { span: o.observation_id },
					});
				}}
			/>
			<SseDebugOverlay
				sse={data.sse}
				label="spans"
				projectId={data.projectId}
			/>
		</>
	);
}

/**
 * Path helper for the trace detail route. The new route is registered
 * under `/observability/traces/$id`; this helper keeps the row-click
 * navigation target in one place so the list pages stay consistent.
 */
function traceDetailPath(traceId: string): string {
	return `/observability/traces/${encodeURIComponent(traceId)}`;
}
