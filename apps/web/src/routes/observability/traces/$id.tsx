import * as React from "react";
import { LuListChecks } from "react-icons/lu";
import { useLocation, useParams } from "@tanstack/react-router";
import { AuthRevalidationContext } from "../../../components/AuthGate";
import { ObservationDetailPanel } from "../../../components/ObservationDetailPanel";
import { SseDebugOverlay } from "../../../components/SseDebugOverlay";
import { StreamToggle } from "../../../components/StreamToggle";
import { TraceHeader } from "../../../components/TraceHeader";
import {
	ObservationScores,
	TraceOnlyScores,
	TraceScores,
	type ScoreLookup,
} from "../../../components/TraceScores";
import { useScorePresence } from "../../../hooks/useScorePresence";
import { TraceWorkspace } from "../../../components/TraceWorkspace";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "../../../components/ui/card";
import { Button } from "../../../components/ui/button";
import { useCoalescedRefresh } from "../../../hooks/useCoalescedRefresh";
import {
	useTraceStream,
	type ObservationRowLike,
} from "../../../hooks/useTraceStream";
import {
	ApiError,
	getTraceDetail,
	normalizeObservationMetadata,
	type ObservationRow,
	type TraceDetailResponse,
	type TraceRow,
} from "../../../lib/api";
import {
	AddToDatasetDialog,
	FeedbackControls,
} from "../../../components/DatasetFeedbackActions";
import { useOptionalProjectSelection } from "../../../components/ProjectProvider";
import {
	canonicalObservationId,
	createTraceModel,
	traceModelObservations,
	upsertLiveObservation,
	type TraceModel,
} from "../../../lib/trace-model";
import { cn } from "../../../lib/utils";

const TRACE_ID_REGEX = /^[0-9a-f]{32}$/;
const HIGHLIGHT_MS = 1_500;
const SPLIT_STORAGE_KEY = "glasshouse.trace-detail.workspace-width";
const MIN_WORKSPACE_WIDTH = 35;
const MAX_WORKSPACE_WIDTH = 70;
const SNAPSHOT_TIMEOUT_MS = 10_000;
const LIVE_BATCH_SIZE = 7;
const OTLP_SPAN_ID = /^[0-9a-f]{16}$/;

function queueObservation(ids: Set<string>, id: string) {
	if (ids.has(id)) return true;
	if (ids.size >= LIVE_BATCH_SIZE) return false;
	ids.add(id);
	return true;
}

function clampWorkspaceWidth(value: number): number {
	return Math.min(
		MAX_WORKSPACE_WIDTH,
		Math.max(MIN_WORKSPACE_WIDTH, Math.round(value)),
	);
}

function initialWorkspaceWidth(): number {
	try {
		const saved = window.localStorage.getItem(SPLIT_STORAGE_KEY);
		const width = saved === null ? Number.NaN : Number(saved);
		return Number.isFinite(width) ? clampWorkspaceWidth(width) : 60;
	} catch {
		return 60;
	}
}

function NotFound({
	children,
}: {
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<Card data-testid="trace-not-found">
			<CardHeader>
				<CardTitle>Trace not found</CardTitle>
			</CardHeader>
			<CardContent>
				<div className="text-sm text-muted-foreground">{children}</div>
			</CardContent>
		</Card>
	);
}

// Neither compact snapshots nor provisional live copies verify a score target.
// Keep this marker out of copied JSON.
const needsDetail = Symbol("needs retained detail");

function normalizeStreamObservation(
	observation: ObservationRowLike | ObservationRow,
	provisional = false,
) {
	return {
		...observation,
		...(provisional && { [needsDetail]: true }),
		metadata: normalizeObservationMetadata(
			observation.metadata,
			observation.type === "generation",
		),
	};
}

export function TraceDetailPage() {
	const { id } = useParams({ from: "/protected/observability/traces/$id" });
	const location = useLocation();
	const project = useOptionalProjectSelection();
	// A retained Project keeps this component's identity, not its request authority.
	const projectId = project?.error
		? null
		: (project?.selectedProjectId ?? null);
	const suspended =
		React.useContext(AuthRevalidationContext) || Boolean(project?.isLoading);
	const canCurate =
		!suspended && project?.selectedProject?.project_role !== "read_only";

	return (
		<TraceDetailPageContent
			key={`${id}:${projectId ?? ""}`}
			id={id}
			searchStr={location.searchStr}
			navigationKey={location.state?.__TSR_key}
			projectId={projectId}
			suspended={suspended}
			canCurate={canCurate}
		/>
	);
}

function TraceDetailPageContent({
	id,
	searchStr,
	navigationKey,
	projectId: selectedProjectId,
	suspended,
	canCurate,
}: {
	id: string;
	searchStr: string;
	navigationKey: string | undefined;
	projectId: string | null;
	suspended: boolean;
	canCurate: boolean;
}) {
	const projectId = suspended ? null : selectedProjectId;
	const spanDeepLink = React.useMemo(() => {
		const span = new URLSearchParams(searchStr).get("span");
		// TanStack quotes numeric-looking string IDs to preserve them as strings.
		return span?.replace(/^"([a-f0-9]{16})"$/, "$1") ?? null;
	}, [searchStr]);
	const validId = TRACE_ID_REGEX.test(id);
	const [model, setModel] = React.useState<TraceModel<TraceRow>>(() =>
		createTraceModel<TraceRow>({ observations: [] }),
	);
	const loaded = React.useRef(model);
	React.useLayoutEffect(() => {
		loaded.current = model;
	}, [model]);
	const [notFound, setNotFound] = React.useState(false);
	const [recordingStatus, setRecordingStatus] = React.useState<
		"recording" | "complete"
	>("recording");
	const [highlightVersions, setHighlightVersions] = React.useState<
		Map<string, number>
	>(new Map());
	const [selectedObservationId, setSelectedObservationId] = React.useState<
		string | null
	>(null);
	const [inspectorOpen, setInspectorOpen] = React.useState(true);
	const [workspaceWidth, setWorkspaceWidth] = React.useState(
		initialWorkspaceWidth,
	);
	const [focusWorkspaceVersion, setFocusWorkspaceVersion] = React.useState(0);
	const [focusInspectorVersion, setFocusInspectorVersion] = React.useState(0);
	const inspectorHeading = React.useRef<HTMLHeadingElement>(null);
	const scoreTrigger = React.useRef<HTMLButtonElement>(null);
	const observationScoreTrigger = React.useRef<HTMLButtonElement>(null);
	const [scoreSelection, setScoreSelection] = React.useState<{
		id: string;
		expanded?: boolean;
	} | null>(null);
	const [scoresOpen, setScoresOpen] = React.useState(false);
	const returnToScores = React.useRef(false);
	const lookupController = React.useRef<AbortController | null>(null);
	const [lookup, setLookup] = React.useState<ScoreLookup | null>(null);
	const pendingSpan = React.useRef(spanDeepLink);
	const [receivedSnapshot, setReceivedSnapshot] = React.useState(false);
	const [snapshotTimedOut, setSnapshotTimedOut] = React.useState(false);
	const [snapshotTruncated, setSnapshotTruncated] = React.useState(false);
	const [detailOmitted, setDetailOmitted] = React.useState(false);
	const pageRequest = React.useRef<AbortController | null>(null);
	const readSequence = React.useRef(0);
	const appliedSequence = React.useRef(0);
	const rowSequences = React.useRef(new Map<string, number>());
	const pendingIds = React.useRef(new Set<string>());
	const partialHistory = React.useRef(false);
	const [reloadRequired, setReloadRequired] = React.useState(false);
	const [checkingRetained, setCheckingRetained] = React.useState(false);

	const [nextCursor, setNextCursor] = React.useState<string | null>(null);
	const [loadingMore, setLoadingMore] = React.useState(false);
	const [loadMoreError, setLoadMoreError] = React.useState<string | null>(null);
	const splitContainerRef = React.useRef<HTMLDivElement>(null);
	const highlightTimersRef = React.useRef(new Map<string, number>());
	const highlightVersionsRef = React.useRef(new Map<string, number>());
	const receivedSnapshotRef = React.useRef(false);
	React.useLayoutEffect(() => {
		if (suspended) setLoadingMore(false);
		return () => pageRequest.current?.abort();
	}, [suspended]);

	const inScope = React.useCallback(
		(row: { trace_id?: unknown; project_id?: unknown }) =>
			(row.trace_id === undefined || row.trace_id === id) &&
			(row.project_id === undefined || row.project_id === projectId),
		[id, projectId],
	);

	const mergePage = React.useCallback(
		(page: TraceDetailResponse, sequence: number) => {
			if (!inScope(page.trace) || !page.observations.every(inScope))
				throw new Error("Unexpected trace scope");
			// A continuation that started earlier can still supply missing rows, but
			// must not roll back a newer summary or a freshly reconciled winner.
			const stale = sequence < appliedSequence.current;
			if (!stale) appliedSequence.current = sequence;
			// A newer continuation may not include the target of an older read.
			const rows = page.observations
				.filter(({ observation_id }) => {
					if ((rowSequences.current.get(observation_id) ?? 0) > sequence)
						return false;
					rowSequences.current.set(observation_id, sequence);
					return true;
				})
				.map((row) => normalizeStreamObservation(row));
			setModel((current) =>
				createTraceModel({
					trace: stale ? current.trace : page.trace,
					observations: [...traceModelObservations(current), ...rows],
				}),
			);
		},
		[inScope],
	);

	const refresh = useCoalescedRefresh(
		validId && projectId ? `${projectId}:${id}` : null,
		async (signal) => {
			if (!projectId || !receivedSnapshotRef.current) return;
			const batch = pendingIds.current;
			pendingIds.current = new Set();
			const restore = () => {
				for (const key of batch) {
					if (!queueObservation(pendingIds.current, key)) {
						setReloadRequired(true);
						break;
					}
				}
			};
			signal.addEventListener("abort", restore);
			const sequence = ++readSequence.current;
			try {
				const page = await getTraceDetail(id, {
					project_id: projectId,
					...(batch.size && { observation_ids: [...batch] }),
					signal,
				});
				if (signal.aborted) return;
				if (
					batch.size &&
					(page.observations.length !== batch.size ||
						[...batch].some(
							(id) =>
								!page.observations.some((row) => row.observation_id === id),
						))
				)
					throw new Error("Incomplete live detail");
				mergePage(page, sequence);
			} catch {
				if (!signal.aborted) setReloadRequired(true);
			} finally {
				signal.removeEventListener("abort", restore);
				if (!signal.aborted) setCheckingRetained(false);
			}
		},
	);

	const clearHighlightTimers = React.useCallback(() => {
		for (const timer of highlightTimersRef.current.values())
			window.clearTimeout(timer);
		highlightTimersRef.current.clear();
	}, []);

	React.useEffect(() => clearHighlightTimers, [clearHighlightTimers]);

	React.useEffect(() => {
		try {
			window.localStorage.setItem(SPLIT_STORAGE_KEY, String(workspaceWidth));
		} catch {}
	}, [workspaceWidth]);

	const cancelLookup = React.useCallback(() => {
		lookupController.current?.abort();
		lookupController.current = null;
		setLookup(null);
	}, []);

	React.useLayoutEffect(() => {
		if (suspended) cancelLookup();
	}, [suspended, cancelLookup]);

	// A new history entry can target the same span. Live updates must not re-arm it.
	React.useLayoutEffect(() => {
		pendingSpan.current = spanDeepLink;
		setScoreSelection(null);
		returnToScores.current = false;
		setLookup(null);
		return () => lookupController.current?.abort();
	}, [navigationKey, spanDeepLink]);

	React.useLayoutEffect(() => {
		if (!focusInspectorVersion) return;
		inspectorHeading.current?.focus({ preventScroll: true });
		inspectorHeading.current?.scrollIntoView?.({
			block: "start",
			inline: "nearest",
		});
	}, [focusInspectorVersion]);

	const closeInspector = React.useCallback(() => {
		cancelLookup();
		setInspectorOpen(false);
		setScoreSelection(null);
		if (returnToScores.current && scoreTrigger.current)
			scoreTrigger.current.focus();
		else setFocusWorkspaceVersion((version) => version + 1);
		returnToScores.current = false;
	}, [cancelLookup]);

	const selectObservation = React.useCallback(
		(observationId: string, fromScores = false) => {
			cancelLookup();
			pendingSpan.current = null;
			returnToScores.current = fromScores;
			setScoresOpen(false);
			setScoreSelection((previous) => {
				if (previous?.id === observationId) return previous;
				return fromScores ? null : { id: observationId };
			});
			setSelectedObservationId(observationId);
			setInspectorOpen(true);
			if (fromScores) setFocusInspectorVersion((version) => version + 1);
		},
		[cancelLookup],
	);

	async function viewObservation(observationId: string, scoreId: string) {
		if (!projectId || notFound || !scoresOpen) return;
		const existing = model.observationsById.get(observationId);
		if (
			existing?.trace_id === id &&
			existing.project_id === projectId &&
			!(needsDetail in existing)
		) {
			selectObservation(observationId, true);
			return;
		}
		cancelLookup();
		const sequence = ++readSequence.current;
		const controller = new AbortController();
		lookupController.current = controller;
		setLookup({ scoreId, status: "loading" });
		try {
			const page = await getTraceDetail(
				id,
				{ project_id: projectId, observation_id: observationId },
				controller.signal,
			);
			if (controller.signal.aborted) return;
			const row = page.observations[0];
			if (
				page.trace.trace_id !== id ||
				page.trace.project_id !== projectId ||
				page.observations.length !== 1 ||
				row?.observation_id !== observationId ||
				row.trace_id !== id ||
				row.project_id !== projectId
			) {
				setLookup({ scoreId, status: "unavailable" });
				return;
			}
			mergePage(page, sequence);
			selectObservation(observationId, true);
		} catch (error) {
			if (!controller.signal.aborted)
				setLookup({
					scoreId,
					status:
						error instanceof ApiError && error.status === 404
							? "unavailable"
							: "error",
				});
		}
	}

	const handlers = React.useMemo(
		() => ({
			onSnapshot: (snapshot: {
				trace?: TraceRow;
				observations: ObservationRowLike[];
				snapshot_truncated?: boolean;
				next_cursor?: string;
				detail_omitted?: boolean;
			}) => {
				if (
					(snapshot.trace && !inScope(snapshot.trace)) ||
					!snapshot.observations.every(inScope)
				)
					return;
				refresh.cancel();
				pageRequest.current?.abort();
				cancelLookup();
				setLoadingMore(false);
				rowSequences.current.clear();
				partialHistory.current = Boolean(
					snapshot.snapshot_truncated ||
						snapshot.detail_omitted ||
						snapshot.next_cursor,
				);
				const retain = receivedSnapshotRef.current && partialHistory.current;
				const previous = retain ? traceModelObservations(loaded.current) : [];
				const pending = pendingIds.current;
				if (!retain) {
					pending.clear();
					setReloadRequired(false);
				} else {
					// A disconnected stream cannot tell us which off-page winners changed.
					// Check exactly the rows we keep, in the same batch as missed events.
					const supplied = new Set(
						snapshot.observations.map((row) => row.observation_id),
					);
					for (const key of supplied) pending.delete(key);
					for (const { observation_id: key } of previous) {
						if (supplied.has(key)) continue;
						if (!OTLP_SPAN_ID.test(key) || !queueObservation(pending, key)) {
							pending.clear();
							setReloadRequired(true);
							break;
						}
					}
				}
				setCheckingRetained(pending.size > 0);
				if (pending.size) refresh.schedule();
				receivedSnapshotRef.current = true;
				setReceivedSnapshot(true);
				setSnapshotTimedOut(false);
				setNotFound(false);
				setRecordingStatus("recording");
				setDetailOmitted(snapshot.detail_omitted === true);
				setSnapshotTruncated(
					snapshot.snapshot_truncated === true ||
						snapshot.detail_omitted === true,
				);
				setNextCursor(
					snapshot.detail_omitted ? "" : (snapshot.next_cursor ?? null),
				);
				setLoadMoreError(null);
				const snapshotObservations = snapshot.observations.map((row) =>
					normalizeStreamObservation(row, snapshot.detail_omitted),
				);
				setModel(
					createTraceModel({
						trace: snapshot.trace,
						observations: [...previous, ...snapshotObservations],
					}),
				);
				if (!retain) {
					clearHighlightTimers();
					highlightVersionsRef.current = new Map();
					setHighlightVersions(highlightVersionsRef.current);
				}
			},
			onObservation: ({
				observation,
				detail_omitted,
			}: {
				observation: ObservationRowLike;
				detail_omitted?: boolean;
			}) => {
				if (!inScope(observation) || !receivedSnapshotRef.current) return;
				if (detail_omitted) {
					pageRequest.current?.abort();
					setLoadingMore(false);
					setDetailOmitted(true);
					setSnapshotTruncated(true);
					setNextCursor("");
				}
				setRecordingStatus("recording");
				const normalizedObservation = normalizeStreamObservation(
					observation,
					true,
				);
				const observationId = canonicalObservationId(
					normalizedObservation.observation_id,
				);
				// Only a complete snapshot establishes that a new identity wasn't
				// already retained off-page. Never replace a winner from a live copy.
				if (!partialHistory.current) {
					setModel((current) =>
						observationId && current.observationsById.has(observationId)
							? current
							: upsertLiveObservation(current, normalizedObservation),
					);
				}
				if (!observationId) return;
				refresh.schedule();
				if (
					OTLP_SPAN_ID.test(observationId) &&
					!queueObservation(pendingIds.current, observationId)
				) {
					setReloadRequired(true);
					return;
				}

				const next = new Map(highlightVersionsRef.current);
				const version = (next.get(observationId) ?? 0) + 1;
				const previousTimer = highlightTimersRef.current.get(observationId);
				if (previousTimer !== undefined) window.clearTimeout(previousTimer);
				next.set(observationId, version);
				highlightVersionsRef.current = next;
				setHighlightVersions(next);
				const timer = window.setTimeout(() => {
					if (highlightVersionsRef.current.get(observationId) !== version)
						return;
					const cleared = new Map(highlightVersionsRef.current);
					cleared.delete(observationId);
					highlightVersionsRef.current = cleared;
					setHighlightVersions(cleared);
					if (highlightTimersRef.current.get(observationId) === timer) {
						highlightTimersRef.current.delete(observationId);
					}
				}, HIGHLIGHT_MS);
				highlightTimersRef.current.set(observationId, timer);
			},
			onStatus: (status: "complete" | "not_found") => {
				if (status === "not_found") {
					refresh.cancel();
					pageRequest.current?.abort();
					cancelLookup();
					setNotFound(true);
				}
				if (status === "complete") setRecordingStatus("complete");
			},
		}),
		[clearHighlightTimers, inScope, refresh, cancelLookup],
	);
	const stream = useTraceStream(id, handlers, projectId);
	React.useLayoutEffect(() => {
		// Completion also closes the transport, but its last burst still counts.
		if (stream.paused && !stream.completed) refresh.cancel();
	}, [refresh, stream.paused, stream.completed]);
	const loadNextPage = React.useCallback(async () => {
		if (!projectId || nextCursor === null || loadingMore) return;
		const sequence = ++readSequence.current;
		const controller = new AbortController();
		pageRequest.current = controller;
		setLoadingMore(true);
		setLoadMoreError(null);
		try {
			const page = await getTraceDetail(id, {
				project_id: projectId,
				cursor: nextCursor || undefined,
				signal: controller.signal,
			});
			if (controller.signal.aborted) return;
			mergePage(page, sequence);
			setDetailOmitted(false);
			setNextCursor(page.next_cursor ?? null);
			setSnapshotTruncated(
				page.response_truncated === true || page.next_cursor !== undefined,
			);
		} catch {
			if (!controller.signal.aborted)
				setLoadMoreError(
					"Unable to load the next observation page. Try again.",
				);
		} finally {
			if (!controller.signal.aborted) setLoadingMore(false);
		}
	}, [id, loadingMore, nextCursor, projectId, mergePage]);
	React.useEffect(() => {
		if (!validId || !projectId || receivedSnapshot || notFound) return;
		const timeout = window.setTimeout(
			() => setSnapshotTimedOut(true),
			SNAPSHOT_TIMEOUT_MS,
		);
		return () => window.clearTimeout(timeout);
	}, [notFound, projectId, receivedSnapshot, validId]);
	const observations = React.useMemo(
		() => traceModelObservations(model),
		[model],
	);

	// A fallback leaves the link pending for later pages; an explicit choice wins.
	React.useEffect(() => {
		if (observations.length === 0) {
			setSelectedObservationId(null);
			return;
		}
		if (
			spanDeepLink &&
			pendingSpan.current === spanDeepLink &&
			model.observationsById.has(spanDeepLink)
		) {
			pendingSpan.current = null;
			setSelectedObservationId(spanDeepLink);
			return;
		}
		if (
			selectedObservationId &&
			model.observationsById.has(selectedObservationId)
		)
			return;
		const root =
			observations.find((observation) => !observation.parent_observation_id) ??
			observations[0];
		setSelectedObservationId(root?.observation_id ?? null);
	}, [navigationKey, observations, model, selectedObservationId, spanDeepLink]);

	const selectedObservation = selectedObservationId
		? (model.observationsById.get(selectedObservationId) ?? null)
		: null;
	const presence = useScorePresence(
		validId && receivedSnapshot && !notFound ? projectId : null,
		id,
		observations,
		selectedObservationId,
	);
	const selectedHasScores =
		selectedObservationId !== null &&
		presence.scored.has(selectedObservationId);
	const expanded =
		scoreSelection?.id === selectedObservationId &&
		(scoreSelection.expanded ?? selectedHasScores);

	function resizeWorkspace(clientX: number) {
		const bounds = splitContainerRef.current?.getBoundingClientRect();
		if (!bounds || bounds.width === 0) return;
		setWorkspaceWidth(
			clampWorkspaceWidth(((clientX - bounds.left) / bounds.width) * 100),
		);
	}

	if (!validId) {
		return (
			<NotFound>
				The id <span className="font-mono">{id}</span> is not a valid
				32-character lowercase hex trace id.
			</NotFound>
		);
	}

	const scores = projectId && (receivedSnapshot || notFound) && (
		<>
			<Button
				ref={scoreTrigger}
				type="button"
				variant="outline"
				size="sm"
				aria-haspopup="dialog"
				onClick={() => setScoresOpen(true)}
			>
				<LuListChecks className="size-3.5" aria-hidden="true" />
				All external scores
			</Button>
			{scoresOpen && (
				<TraceScores
					onRefreshPresence={presence.refresh}
					onDismiss={() => {
						cancelLookup();
						setScoresOpen(false);
						scoreTrigger.current?.focus();
					}}
					observationName={(targetId) => {
						const row = model.observationsById.get(targetId);
						return !notFound &&
							row?.trace_id === id &&
							row.project_id === projectId &&
							typeof row.name === "string"
							? row.name
							: undefined;
					}}
					projectId={projectId}
					traceId={id}
					lookup={lookup}
					onViewObservation={notFound ? undefined : viewObservation}
				/>
			)}
		</>
	);
	if (notFound) {
		return (
			<NotFound>
				<div className="flex flex-wrap items-center gap-3">
					<span>
						Telemetry is unavailable for <code className="break-all">{id}</code>
						.
					</span>
					{scores}
				</div>
			</NotFound>
		);
	}

	return (
		<div
			hidden={suspended}
			className="space-y-4"
			data-testid="trace-detail-page"
		>
			<TraceHeader
				traceId={id}
				usageProjectId={projectId}
				traceScores={
					projectId &&
					presence.trace && (
						<TraceOnlyScores
							projectId={projectId}
							traceId={id}
							onRefreshPresence={presence.refresh}
						/>
					)
				}
				observations={observations}
				trace={model.trace}
				recordingStatus={recordingStatus}
				streamControl={
					<StreamToggle
						sse={stream}
						className="max-w-full max-sm:[&>button]:grid max-sm:[&>button]:grid-cols-[auto_auto_auto] max-sm:[&>button]:gap-x-1 max-sm:[&>button]:gap-y-0 max-sm:[&>button]:px-1.5 max-sm:[&>button>span:last-child]:col-span-full max-sm:[&>button>span:last-child]:min-w-0 max-sm:[&>button>span:last-child]:text-center"
					/>
				}
				actions={
					<>
						<FeedbackControls
							projectId={selectedProjectId}
							suspended={suspended}
							traceId={id}
							label="trace"
							canCurate={canCurate}
						/>
						<AddToDatasetDialog
							projectId={selectedProjectId}
							traceId={id}
							label="trace"
							canCurate={canCurate}
						/>
						{scores}
					</>
				}
				onRefresh={() => {
					if (reloadRequired) {
						refresh.cancel();
						pageRequest.current?.abort();
						cancelLookup();
						pendingIds.current.clear();
						receivedSnapshotRef.current = false;
						setReceivedSnapshot(false);
						setModel(createTraceModel({ observations: [] }));
						setNextCursor(null);
						setSnapshotTruncated(false);
						setCheckingRetained(false);
						setReloadRequired(false);
					}
					presence.refresh();
					setRecordingStatus("recording");
					stream.reconnect();
				}}
			/>
			{checkingRetained && !reloadRequired && (
				<p role="status" className="text-sm text-muted-foreground">
					Loaded observations may be stale until the live check finishes.
				</p>
			)}
			{reloadRequired && (
				<p role="alert" className="text-sm text-destructive">
					Some live updates could not be verified. Loaded observations may be
					stale. Use Refresh to reload from the first page.
				</p>
			)}
			{(snapshotTimedOut || stream.debug.lastError) && !receivedSnapshot && (
				<div
					className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
					role="alert"
				>
					<span>
						{stream.debug.lastError
							? `Live trace connection failed: ${stream.debug.lastError}`
							: "The trace snapshot is taking longer than expected."}
					</span>
					<Button
						type="button"
						variant="outline"
						onClick={() => {
							setSnapshotTimedOut(false);
							stream.reconnect();
						}}
					>
						Retry connection
					</Button>
				</div>
			)}
			{snapshotTruncated && (
				<div
					className="rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground"
					role="status"
				>
					<div>
						{detailOmitted
							? "Large live trace details are omitted from this bounded stream. Load the retained details over a separate authorized read."
							: "This live snapshot is safely limited to a bounded first page."}
						{!detailOmitted &&
							(nextCursor !== null
								? " Load later pages to inspect the complete retained trace."
								: " No later page is currently available.")}
					</div>
					{nextCursor !== null && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => void loadNextPage()}
							disabled={loadingMore}
						>
							{loadingMore
								? "Loading observations…"
								: detailOmitted
									? "Load full trace details"
									: "Load remaining observations"}
						</Button>
					)}
					{loadMoreError && <div role="alert">{loadMoreError}</div>}
				</div>
			)}
			<div
				ref={splitContainerRef}
				className={cn(
					"grid grid-cols-1 gap-4",
					inspectorOpen
						? "xl:gap-0 xl:grid-cols-[minmax(0,var(--trace-workspace-width))_0.5rem_minmax(22rem,1fr)]"
						: "xl:grid-cols-[minmax(0,1fr)_auto]",
				)}
				style={
					inspectorOpen
						? ({
								"--trace-workspace-width": `${workspaceWidth}%`,
							} as React.CSSProperties)
						: undefined
				}
			>
				<TraceWorkspace
					observations={observations}
					scoredIds={presence.scored}
					onVisibleRows={presence.onVisible}
					selectedObservationId={selectedObservationId}
					onSelectObservation={selectObservation}
					highlightVersions={highlightVersions}
					malformedObservationCount={model.malformedObservationCount}
					onCloseInspector={closeInspector}
					focusRequestVersion={focusWorkspaceVersion}
					revealRequestVersion={focusInspectorVersion}
				/>
				{inspectorOpen && (
					<div
						className="relative hidden cursor-col-resize touch-none xl:block"
						role="separator"
						tabIndex={0}
						aria-label="Resize trace workspace and inspector"
						aria-orientation="vertical"
						aria-valuemin={MIN_WORKSPACE_WIDTH}
						aria-valuemax={MAX_WORKSPACE_WIDTH}
						aria-valuenow={workspaceWidth}
						onPointerDown={(event) => {
							event.currentTarget.setPointerCapture(event.pointerId);
							resizeWorkspace(event.clientX);
						}}
						onPointerMove={(event) => {
							if (event.currentTarget.hasPointerCapture(event.pointerId))
								resizeWorkspace(event.clientX);
						}}
						onPointerUp={(event) => {
							if (event.currentTarget.hasPointerCapture(event.pointerId))
								event.currentTarget.releasePointerCapture(event.pointerId);
						}}
						onKeyDown={(event) => {
							if (event.key === "ArrowLeft") {
								event.preventDefault();
								setWorkspaceWidth((width) => clampWorkspaceWidth(width - 2));
							} else if (event.key === "ArrowRight") {
								event.preventDefault();
								setWorkspaceWidth((width) => clampWorkspaceWidth(width + 2));
							} else if (event.key === "Home") {
								event.preventDefault();
								setWorkspaceWidth(MIN_WORKSPACE_WIDTH);
							} else if (event.key === "End") {
								event.preventDefault();
								setWorkspaceWidth(MAX_WORKSPACE_WIDTH);
							}
						}}
						data-testid="trace-detail-splitter"
					>
						<span
							className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border"
							aria-hidden="true"
						/>
					</div>
				)}
				{inspectorOpen ? (
					<ObservationDetailPanel
						headingRef={inspectorHeading}
						projectId={receivedSnapshot ? projectId : null}
						scores={
							receivedSnapshot &&
							projectId &&
							selectedObservation?.project_id === projectId &&
							selectedObservation.trace_id === id && (
								<ObservationScores
									key={selectedObservation.observation_id}
									projectId={projectId}
									traceId={id}
									observationId={selectedObservation.observation_id}
									hasScores={selectedHasScores}
									expanded={expanded}
									onExpandedChange={(expanded) =>
										setScoreSelection({
											id: selectedObservation.observation_id,
											expanded,
										})
									}
									onRefreshPresence={presence.refresh}
									triggerRef={observationScoreTrigger}
								/>
							)
						}
						onJumpToScores={
							expanded
								? () => {
										observationScoreTrigger.current?.focus({
											preventScroll: true,
										});
										observationScoreTrigger.current?.scrollIntoView({
											block: "start",
										});
									}
								: undefined
						}
						traceId={id}
						observation={selectedObservation}
						actions={
							selectedObservation ? (
								<>
									<FeedbackControls
										projectId={selectedProjectId}
										suspended={suspended}
										traceId={id}
										observationId={selectedObservation.observation_id}
										label="Observation"
										canCurate={canCurate}
									/>
									<AddToDatasetDialog
										projectId={selectedProjectId}
										traceId={id}
										observationId={selectedObservation.observation_id}
										label="Observation"
										canCurate={canCurate}
									/>
								</>
							) : undefined
						}
						onClose={closeInspector}
					/>
				) : (
					<aside
						className="mt-4 flex items-start rounded-lg border bg-card p-3 xl:mt-0 xl:self-stretch xl:rounded-none xl:border-y-0 xl:border-r-0 xl:border-l xl:bg-muted/20"
						aria-label="Inspector"
					>
						<Button
							type="button"
							variant="outline"
							onClick={() => setInspectorOpen(true)}
							data-testid="show-inspector"
						>
							Show inspector
						</Button>
					</aside>
				)}
			</div>
			<SseDebugOverlay
				sse={stream}
				label={`trace/${id.slice(0, 8)}…`}
				projectId={projectId}
			/>
		</div>
	);
}
