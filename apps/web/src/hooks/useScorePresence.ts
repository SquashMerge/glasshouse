import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getScorePresence } from "../lib/api";
import type { CanonicalObservation } from "../lib/trace-model";

const BATCH_SIZE = 100;
const COALESCE_MS = 500;
const REVALIDATE_MS = 30_000;

// The enclosing trace page is keyed by Project and Trace. Keep the cache local:
// a closed page must not supply markers to another session or Project.
export function useScorePresence(
	projectId: string | null,
	traceId: string,
	observations: readonly CanonicalObservation[],
	selectedId: string | null,
) {
	const ids = useMemo(
		() =>
			new Set(
				observations
					.filter(
						(row) =>
							row.project_id === projectId &&
							row.trace_id === traceId &&
							/^[0-9a-f]{16}$/.test(row.observation_id),
					)
					.map((row) => row.observation_id),
			),
		[observations, projectId, traceId],
	);
	const [presence, setPresence] = useState({
		trace: false,
		scored: new Set<string>(),
	});
	const [revision, setRevision] = useState(0);
	const refresh = useCallback(() => setRevision((value) => value + 1), []);
	const demand = useRef({ ids, selectedId });
	const visible = useRef<readonly string[]>([]);
	const schedule = useRef<(() => void) | null>(null);
	const onVisible = useCallback((rows: readonly string[]) => {
		visible.current = rows;
		schedule.current?.();
	}, []);

	useLayoutEffect(() => {
		demand.current = { ids, selectedId };
		schedule.current?.();
	}, [ids, selectedId]);

	useLayoutEffect(() => {
		if (!projectId) return;
		const controller = new AbortController();
		const { signal } = controller;
		const attempted = new Set<string>();
		let busy = false;
		let timer: number | undefined;
		let lastRead = 0;

		// Recompute demand when the single in-flight probe finishes, rather than
		// queueing every intermediate scroll position or streamed observation.
		async function check() {
			timer = undefined;
			if (busy || signal.aborted || !projectId) return;
			const { ids, selectedId } = demand.current;
			const batch = new Set<string>();
			function include(id: string) {
				if (ids.has(id) && !attempted.has(id) && batch.size < BATCH_SIZE)
					batch.add(id);
			}
			if (selectedId) include(selectedId);
			for (const id of visible.current) include(id);
			let index = 0;
			for (const id of ids) {
				if (index++ === BATCH_SIZE) break;
				include(id);
			}
			if (lastRead && !batch.size) return;
			busy = true;
			lastRead = Date.now();
			for (const id of batch) attempted.add(id);
			try {
				const result = await getScorePresence(
					{
						project_id: projectId,
						trace_id: traceId,
						observation_ids: [...batch],
					},
					signal,
				);
				if (
					signal.aborted ||
					typeof result.trace_has_scores !== "boolean" ||
					!Array.isArray(result.observation_ids) ||
					result.observation_ids.length > batch.size ||
					result.observation_ids.some((id) => !batch.has(id))
				)
					return;
				setPresence((previous) => {
					const scored = new Set(previous.scored);
					for (const id of batch) scored.delete(id);
					for (const id of result.observation_ids) scored.add(id);
					return { trace: result.trace_has_scores, scored };
				});
			} catch {
				// A missing hint is not a negative result. Manual reads stay available.
			} finally {
				busy = false;
				if (!signal.aborted) enqueue();
			}
		}
		function enqueue() {
			if (busy || timer !== undefined) return;
			timer = window.setTimeout(
				check,
				Math.max(0, lastRead + COALESCE_MS - Date.now()),
			);
		}
		function onVisibleTab() {
			if (!document.hidden && Date.now() - lastRead >= REVALIDATE_MS) refresh();
		}
		schedule.current = enqueue;
		void check();
		document.addEventListener("visibilitychange", onVisibleTab);
		return () => {
			schedule.current = null;
			controller.abort();
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", onVisibleTab);
		};
	}, [projectId, traceId, revision, refresh]);

	return {
		trace: presence.trace,
		scored: useMemo(
			() => new Set([...presence.scored].filter((id) => ids.has(id))),
			[ids, presence.scored],
		),
		refresh,
		onVisible: projectId && ids.size > BATCH_SIZE ? onVisible : undefined,
	};
}
