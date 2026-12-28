import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useProjectSelection } from "../components/ProjectProvider";
import { type TimeRange, toApiParams } from "../components/TimeRangePicker";
import type { ListTracesParams, ListObservationsParams } from "../lib/api";
import { useCoalescedRefresh } from "./useCoalescedRefresh";
import { useEventSource } from "./useEventSource";

const HIGHLIGHT_CAP = 30;
const LIVE_PAGE_LIMIT = 2;
type Bounds = ReturnType<typeof toApiParams>;
type Continuation = { cursor: string; bounds: Bounds };
type Identity = { project_id: string; trace_id: string };
type Filters = Omit<
	ListTracesParams & ListObservationsParams,
	"project_id" | "cursor" | "offset"
>;

export function useLiveList<Row extends Identity>(
	resource: "traces" | "observations",
	filters: Filters,
	timeRange: TimeRange,
	read: (
		params: Filters &
			Bounds & { project_id: string; cursor?: string; signal: AbortSignal },
	) => Promise<{
		items: Row[];
		total: number;
		next_cursor?: string;
	}>,
	keyOf: (row: Row) => string,
) {
	const project = useProjectSelection();
	const projectId =
		project.isLoading || project.error ? null : project.selectedProjectId;
	const client = useQueryClient();
	const queryKey = [resource, projectId, filters, timeRange];
	const scope = JSON.stringify(queryKey);
	const query = useInfiniteQuery({
		queryKey,
		queryFn: async ({ pageParam, signal }) => {
			if (!projectId) throw new Error("No Project selected");
			// Advance relative windows on refresh, never mid-cursor.
			const bounds =
				pageParam?.bounds ?? toApiParams(timeRange, "milliseconds");
			const page = await read({
				...filters,
				...bounds,
				project_id: projectId,
				cursor: pageParam?.cursor,
				signal,
			});
			return { ...page, bounds };
		},
		initialPageParam: undefined as Continuation | undefined,
		enabled: Boolean(projectId),
		getNextPageParam: (page) =>
			page.next_cursor
				? { cursor: page.next_cursor, bounds: page.bounds }
				: undefined,
	});
	const items = React.useMemo(() => {
		const ids = new Set<string>();
		const out: Row[] = [];
		for (const page of query.data?.pages ?? []) {
			for (const row of page.items) {
				const key = keyOf(row);
				if (ids.has(key)) continue;
				ids.add(key);
				out.push(row);
			}
		}
		return out;
	}, [query.data, keyOf]);
	const [highlights, setHighlights] = React.useState({
		scope,
		versions: new Map<string, number>(),
	});
	const [buffered, setBuffered] = React.useState<string | null>(null);
	React.useLayoutEffect(() => setBuffered(null), [scope]);
	const [visible, setVisible] = React.useState(
		() => document.visibilityState !== "hidden",
	);
	React.useEffect(() => {
		const onVis = () => setVisible(document.visibilityState !== "hidden");
		document.addEventListener("visibilitychange", onVis);
		return () => document.removeEventListener("visibilitychange", onVis);
	}, []);

	const refresh = useCoalescedRefresh(
		visible && projectId ? scope : null,
		async (signal): Promise<void> => {
			const state = client.getQueryState<typeof query.data>(queryKey);
			if (!state || !projectId || sse.paused) return;
			if (state.fetchStatus !== "idle") {
				// A frame during initial load or pagination may postdate that read.
				refresh.schedule();
				return;
			}
			// Infinite queries replay every loaded page. Preserve deep browsing
			// instead of issuing an unbounded chain of reads on every burst.
			if ((state.data?.pages.length ?? 0) > LIVE_PAGE_LIMIT) {
				setBuffered(scope);
				return;
			}
			const cancel = () => void client.cancelQueries({ queryKey, exact: true });
			signal.addEventListener("abort", cancel);
			try {
				await query.refetch({ cancelRefetch: false });
			} finally {
				signal.removeEventListener("abort", cancel);
			}
		},
	);
	const sse = useEventSource<{ trace?: Row; observation?: Row }>(
		projectId
			? `/v1/${resource}/events?project_id=${encodeURIComponent(projectId)}`
			: "",
		{
			enabled: visible && Boolean(projectId),
			onOpen: refresh.schedule,
			onMessage: ({ data }) => {
				const event = resource === "traces" ? data.trace : data.observation;
				if (!event || event.project_id !== projectId) return;
				if (filters.trace_id && event.trace_id !== filters.trace_id) return;
				// The export is neither a canonical row nor proof of a new identity.
				refresh.schedule();
				const id = keyOf(event);
				setHighlights((previous) => {
					const versions = new Map(
						previous.scope === scope ? previous.versions : undefined,
					);
					const version = (versions.get(id) ?? 0) + 1;
					versions.delete(id);
					versions.set(id, version);
					if (versions.size > HIGHLIGHT_CAP)
						versions.delete(versions.keys().next().value!);
					return { scope, versions };
				});
			},
		},
	);
	React.useLayoutEffect(() => {
		if (sse.paused) refresh.cancel();
	}, [refresh, sse.paused]);

	return {
		projectId,
		items,
		total: query.data?.pages[0]?.total ?? 0,
		isLoading: query.isLoading,
		isError: query.error,
		hasNextPage: query.hasNextPage,
		fetchNextPage: () => {
			if (query.hasNextPage && !query.isFetching)
				void query.fetchNextPage({ cancelRefetch: false });
		},
		refetch: query.refetch,
		highlightVersions:
			highlights.scope === scope ? highlights.versions : undefined,
		jumpToLatest:
			buffered === scope
				? () => {
						setBuffered(null);
						void client.resetQueries({ queryKey, exact: true });
					}
				: null,
		sse,
	};
}
