/**
 * `TraceDetailPage` — live-updating detail view at
 * `/observability/traces/:id`. The component is the canonical consumer of
 * `useTraceStream`; we mock that hook here so the test can drive the
 * snapshot / observation / status callbacks deterministically without
 * actually opening an SSE stream.
 *
 * AC1 — invalid id renders "Trace not found", SSE is not opened.
 * AC6 — Recording → Recorded pill transition on `onStatus("complete")`.
 * AC7 — Pause / Resume; live indicator greys out during pause.
 * AC8 — `?span=<observation_id>` deep-link auto-selects the matching row on
 *      mount (spans-tab row click); verified via the
 *      `data-observation-id`/`data-selected` selectors.
 */
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	render,
	screen,
	waitFor,
	act,
	fireEvent,
	cleanup,
	within,
} from "@testing-library/react";
import { TraceDetailPage } from "../../src/routes/observability/traces/$id";
import { ObservationDetailPanel } from "../../src/components/ObservationDetailPanel";
import { noReports, origin, reports } from "../fixtures/usage";
import {
	ApiError,
	getScorePresence,
	getTraceDetail,
	listTraceScores,
	type ApiScore,
	type ObservationRow,
	type TraceRow,
} from "../../src/lib/api";

vi.mock("../../src/lib/api", async () => {
	const actual =
		await vi.importActual<typeof import("../../src/lib/api")>(
			"../../src/lib/api",
		);
	return {
		...actual,
		getScorePresence: vi.fn(),
		getTraceDetail: vi.fn(),
		getOwnFeedback: vi.fn().mockResolvedValue(null),
		listTraceScores: vi
			.fn()
			.mockResolvedValue({ items: [], next_cursor: null }),
	};
});

const mockedGetTraceDetail = vi.mocked(getTraceDetail);

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const VALID_ID = "0123456789abcdef0123456789abcdef";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";

interface MockTraceStreamHandle {
	callbacks: {
		onSnapshot: (msg: {
			trace?: TraceRow;
			observations: Array<Record<string, unknown>>;
			snapshot_truncated?: boolean;
			next_cursor?: string;
			detail_omitted?: boolean;
		}) => void;
		onObservation: (msg: {
			observation: Record<string, unknown>;
			detail_omitted?: boolean;
		}) => void;
		onStatus: (status: "complete" | "not_found") => void;
	} | null;
	setPaused: (p: boolean) => void;
	setStatus: (s: "connecting" | "open" | "closed") => void;
}

const handleByTraceId = new Map<string, MockTraceStreamHandle>();
const projectIdByTraceId = new Map<string, string | null | undefined>();

vi.mock("../../src/hooks/useTraceStream", async () => {
	const actual = await vi.importActual<
		typeof import("../../src/hooks/useTraceStream")
	>("../../src/hooks/useTraceStream");
	return {
		...actual,
		useTraceStream: (
			traceId: string,
			options: {
				onSnapshot: (msg: {
					trace?: TraceRow;
					observations: Array<Record<string, unknown>>;
				}) => void;
				onObservation: (msg: { observation: Record<string, unknown> }) => void;
				onStatus: (status: "complete" | "not_found") => void;
			},
			projectId?: string | null,
		) => {
			// Mirror the real hook's contract: invalid id → don't emit a handle
			// (the page short-circuits before calling the hook in production).
			// We still render the hook unconditionally for Rules of Hooks, but
			// if the id fails the regex we skip the registration effect.
			const [paused, setPaused] = React.useState(false);
			const [status, setStatus] = React.useState<
				"connecting" | "open" | "closed"
			>("open");

			const handle: MockTraceStreamHandle = {
				callbacks: options,
				setPaused,
				setStatus,
			};
			React.useLayoutEffect(() => {
				if (!/^[0-9a-f]{32}$/.test(traceId)) return;
				handleByTraceId.set(traceId, handle);
				projectIdByTraceId.set(traceId, projectId);
				return () => {
					if (handleByTraceId.get(traceId) === handle)
						handleByTraceId.delete(traceId);
					projectIdByTraceId.delete(traceId);
				};
			}, [projectId, traceId]);

			return {
				get status() {
					return status;
				},
				get paused() {
					return paused;
				},
				get lastEventAt() {
					return Date.now();
				},
				reconnect: (next?: { pause?: boolean }) => {
					if (next?.pause !== undefined) {
						if (next.pause) {
							setPaused(true);
							setStatus("closed");
						} else {
							setPaused(false);
							setStatus("open");
						}
					}
				},
				get debug() {
					return {
						framesReceived: 0,
						bufferDepth: 0,
						reconnectAttempts: 0,
						lastError: null,
					};
				},
				pause: () => {
					setPaused(true);
					setStatus("closed");
				},
				resume: () => {
					setPaused(false);
					setStatus("open");
				},
			};
		},
	};
});

let selectedProjectId: string | null = null;
let selectedProjectRole: "user" | "read_only" = "user";
let projectLoading = false;

vi.mock("../../src/components/ProjectProvider", () => ({
	useOptionalProjectSelection: () =>
		selectedProjectId
			? {
					selectedProjectId,
					isLoading: projectLoading,
					selectedProject: { project_role: selectedProjectRole },
				}
			: null,
}));

// We mock `@tanstack/react-router` so we can supply our own `useParams` /
// `useLocation` values without standing up a real router instance.
let __params: { id: string } = { id: VALID_ID };
let __location = { searchStr: "", state: { __TSR_key: "initial" } };

vi.mock("@tanstack/react-router", async () => {
	const actual = await vi.importActual<typeof import("@tanstack/react-router")>(
		"@tanstack/react-router",
	);
	return {
		...actual,
		useParams: <T extends Record<string, string>>(_opts?: {
			from?: string;
		}): T => {
			return __params as unknown as T;
		},
		useLocation: () => __location,
	};
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setRoute(id: string, span?: string, key = "initial"): void {
	__params = { id };
	__location = {
		searchStr: span ? `?span=${span}` : "",
		state: { __TSR_key: key },
	};
}

function makeObservation(
	overrides: Partial<{
		observation_id: string;
		parent_observation_id: string | null;
		name: string;
		start_time: string;
		duration_ms: number | null;
		status: "ok" | "error";
		model: string | null;
		input_text: string;
		output_text: string;
		metadata: string;
		input_retained_truncated: boolean;
		output_retained_truncated: boolean;
	}> = {},
): Record<string, unknown> {
	return {
		observation_id: overrides.observation_id ?? "obs-1",
		parent_observation_id: overrides.parent_observation_id ?? null,
		name: overrides.name ?? "root",
		start_time: overrides.start_time ?? "2026-01-01T00:00:00Z",
		duration_ms: overrides.duration_ms ?? 100,
		status: overrides.status ?? "ok",
		model: overrides.model ?? null,
		input_text: overrides.input_text ?? "",
		output_text: overrides.output_text ?? "",
		input_retained_truncated: overrides.input_retained_truncated ?? false,
		output_retained_truncated: overrides.output_retained_truncated ?? false,
		metadata: overrides.metadata ?? "{}",
	};
}

function renderAt(id: string, span?: string): ReturnType<typeof render> {
	setRoute(id, span);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(<TraceDetailPage />, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
}

beforeEach(() => {
	handleByTraceId.clear();
	projectIdByTraceId.clear();
	mockedGetTraceDetail.mockReset();
	vi.mocked(getScorePresence)
		.mockReset()
		.mockResolvedValue({ trace_has_scores: false, observation_ids: [] });
	vi.mocked(listTraceScores)
		.mockReset()
		.mockResolvedValue({ items: [], next_cursor: null });
	selectedProjectId = null;
	selectedProjectRole = "user";
	projectLoading = false;
	setRoute(VALID_ID);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	setRoute(VALID_ID);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Whole Trace usage", () => {
	const trace = { project_id: PROJECT_ID, trace_id: VALID_ID } as TraceRow;
	const detail = { trace, observations: [], trace_usage: reports };
	const toggle = () => screen.getByRole("button", { name: "Token usage" });
	function start() {
		selectedProjectId = PROJECT_ID;
		const page = renderAt(VALID_ID);
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				trace: { ...trace, scores_summary: "98765,12345" },
				observations: [
					makeObservation(),
					makeObservation({ observation_id: "child", name: "step" }),
				],
				snapshot_truncated: true,
				next_cursor: "later",
			}),
		);
		return page;
	}

	it("reads one independent summary on demand over a partial tree, preserving precision and selection", async () => {
		start();
		const step = screen.getByRole("treeitem", { name: /step/ });
		fireEvent.click(within(step).getByTestId("waterfall-bar"));
		fireEvent.click(screen.getByRole("button", { name: "Tree" }));
		expect(toggle()).toHaveAttribute("aria-expanded", "false");
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
		const pending = Promise.withResolvers<typeof detail>();
		mockedGetTraceDetail.mockReturnValueOnce(pending.promise);
		fireEvent.click(toggle());
		expect(screen.getByText(/Loading token usage/)).toBeVisible();
		expect(mockedGetTraceDetail).toHaveBeenCalledExactlyOnceWith(
			VALID_ID,
			{ project_id: PROJECT_ID },
			expect.any(AbortSignal),
		);
		await act(async () => pending.resolve(detail));
		const region = screen.getByRole("region", { name: "Whole retained Trace" });
		for (const label of [
			"Input",
			"Output",
			"Cache read",
			"Cache write",
			"Reasoning",
			"Reported total",
		]) {
			expect(within(region).getByText(label)).toBeVisible();
		}
		expect(region).toHaveTextContent("18014398509481981");
		expect(region).toHaveTextContent(/Output\s*0/);
		expect(region).toHaveTextContent(/Reported total\s*No report/);
		expect(region).toHaveTextContent(/2 of 7 observations contributed/i);
		expect(region).toHaveTextContent(/1 withheld/i);
		expect(region).toHaveTextContent(/partial/i);
		expect(region).toHaveTextContent(/not billing/i);
		expect(region).not.toHaveTextContent("98765");
		fireEvent.click(screen.getByTestId("refresh-trace"));
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(1);
		mockedGetTraceDetail.mockResolvedValueOnce({
			...detail,
			trace_usage: noReports,
		});
		fireEvent.click(
			within(region).getByRole("button", { name: "Refresh usage" }),
		);
		expect(await within(region).findByText(/No measurement/)).toBeVisible();
		expect(region).not.toHaveTextContent("18014398509481981");
		expect(step).toHaveAttribute("aria-selected", "true");
		expect(screen.getByRole("button", { name: "Tree" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(screen.getByText("Load remaining observations")).toBeVisible();
	});

	it("distinguishes read budget, failure and retry without treating any as an empty scan", async () => {
		start();
		mockedGetTraceDetail
			.mockResolvedValueOnce({
				...detail,
				trace_usage: {
					...origin,
					status: "unavailable",
					reason: "budget_exceeded",
				},
			})
			.mockRejectedValueOnce(new Error("private"))
			.mockResolvedValueOnce(detail);
		fireEvent.click(toggle());
		expect(await screen.findByText(/unavailable.*budget/i)).toBeVisible();
		fireEvent.click(screen.getByRole("button", { name: "Retry usage" }));
		expect(await screen.findByText(/Could not load token usage/)).toBeVisible();
		expect(screen.queryByText(/No measurement|private/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Retry usage" }));
		expect(await screen.findByText("18014398509481981")).toBeVisible();
	});

	it.each(["Project", "Trace", "suspension"])(
		"drops a late read across %s changes",
		async (change) => {
			const page = start();
			const pending = Promise.withResolvers<typeof detail>();
			mockedGetTraceDetail.mockReturnValueOnce(pending.promise);
			fireEvent.click(toggle());
			if (change === "Project") selectedProjectId = OTHER_PROJECT_ID;
			if (change === "Trace") setRoute("f".repeat(32));
			if (change === "suspension") projectLoading = true;
			page.rerender(<TraceDetailPage />);
			expect(mockedGetTraceDetail.mock.calls[0]?.[2]?.aborted).toBe(true);
			await act(async () => pending.resolve(detail));
			projectLoading = false;
			page.rerender(<TraceDetailPage />);
			expect(screen.queryByText("18014398509481981")).toBeNull();
		},
	);

	it("rejects a response for another Project rather than borrowing evidence", async () => {
		start();
		mockedGetTraceDetail.mockResolvedValueOnce({
			...detail,
			trace: { ...trace, project_id: OTHER_PROJECT_ID },
		});
		fireEvent.click(toggle());
		expect(await screen.findByText(/Could not load token usage/)).toBeVisible();
		expect(screen.queryByText("18014398509481981")).toBeNull();
	});
});

describe("Selected Observation evidence", () => {
	const scope = { project_id: PROJECT_ID, trace_id: VALID_ID };
	const first = "a".repeat(16);
	const second = "b".repeat(16);
	const usage = {
		schema_version: 1,
		invocation: "unproven",
		input_tokens: {
			status: "reported",
			count: 0,
			source: "gen_ai.usage.input_tokens",
		},
		output_tokens: { status: "invalid" },
		cache_read_input_tokens: { status: "duplicate" },
		cache_write_input_tokens: { status: "conflict" },
		reasoning_tokens: { status: "absent" },
		total_tokens: {
			status: "reported",
			count: 9007199254740991,
			source: "llm.token_count.total",
		},
	} as const;
	const row = { ...scope, observation_id: second } as ObservationRow;
	const page = {
		trace: scope as TraceRow,
		trace_usage: reports,
		observations: [
			{
				...row,
				usage,
				retained_text: {
					schema_version: 1 as const,
					input: { pre_clip_bytes: 8195, retained_bytes: 8191, clipped: true },
					output: { pre_clip_bytes: 256, retained_bytes: 256, clipped: false },
				},
			},
		],
	};
	const button = () =>
		screen.getByRole("button", { name: "Usage and retained text" });
	function start() {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID);
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: [
					{ ...scope, ...makeObservation({ observation_id: first }) },
					{
						...scope,
						...makeObservation({
							observation_id: second,
							parent_observation_id: first,
							name: "child",
							input_text: "tiny",
							output_text: "excerpt",
						}),
						output_excerpt_truncated: true,
					},
				],
			}),
		);
		const bar = screen.getByRole("button", {
			name: /Select child waterfall bar/,
		});
		act(() => bar.focus());
		fireEvent.click(bar);
		expect(bar).toHaveFocus();
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
		fireEvent.click(button());
	}

	it("reads the selected span only and separates ingestion from excerpt and independent field reports", async () => {
		mockedGetTraceDetail.mockResolvedValueOnce(page);
		start();
		expect(mockedGetTraceDetail).toHaveBeenCalledExactlyOnceWith(
			VALID_ID,
			{ project_id: PROJECT_ID, observation_id: second },
			expect.any(AbortSignal),
		);
		const panel = screen.getByTestId("observation-detail");
		expect(
			await within(panel).findByText("gen_ai.usage.input_tokens"),
		).toBeVisible();
		for (const text of [
			"Input0",
			"invalid",
			"duplicate",
			"conflict",
			"absent",
			"9007199254740991",
			"llm.token_count.total",
			"unproven",
			"not billing",
			"8195",
			"8191",
			"256",
			"UTF-8",
			"Clipped at ingestion",
			"Not clipped at ingestion",
			"Output is a read excerpt",
		]) {
			expect(panel).toHaveTextContent(text);
		}
		expect(panel).not.toHaveTextContent("18014398509481981");
		fireEvent.click(screen.getByTestId("open-trace-json"));
		expect(screen.getByTestId("trace-raw-json")).not.toHaveTextContent("8195");
		expect(
			screen.getByRole("button", {
				name: "External scores for this observation",
			}),
		).toHaveAttribute("aria-expanded", "false");
	});

	it("shows legacy unknowns without inventing usage or lengths from the snippets or flags", async () => {
		mockedGetTraceDetail.mockResolvedValueOnce({
			...page,
			observations: [{ ...row, input_retained_truncated: true }],
		});
		start();
		expect(await screen.findByText(/Token reports unknown/)).toBeVisible();
		expect(
			screen.getAllByText(/Ingestion clipping and byte counts unknown/),
		).toHaveLength(2);
		expect(
			screen.queryByText(/Clipped at ingestion|4 bytes|7 bytes|No measurement/),
		).toBeNull();
	});

	it("rejects the wrong span, retries, and never shows a late point read on the next selection", async () => {
		const pending = Promise.withResolvers<typeof page>();
		mockedGetTraceDetail
			.mockResolvedValueOnce({
				...page,
				observations: [{ ...row, observation_id: first }],
			})
			.mockReturnValueOnce(pending.promise);
		start();
		fireEvent.click(
			await screen.findByRole("button", { name: "Retry evidence" }),
		);
		expect(screen.getByText(/Loading observation evidence/)).toBeVisible();
		fireEvent.click(screen.getByRole("treeitem", { name: /root/ }));
		expect(mockedGetTraceDetail.mock.calls[1]?.[2]?.aborted).toBe(true);
		await act(async () => pending.resolve(page));
		expect(screen.queryByText("llm.token_count.total")).toBeNull();
		expect(button()).toHaveAttribute("aria-expanded", "false");
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(2);
	});
});

function openScores() {
	const trigger = screen.getByRole("button", { name: "All external scores" });
	trigger.focus();
	fireEvent.click(trigger);
	return within(screen.getByRole("dialog", { name: "External scores" }));
}

it("shows paged external scores without an inspector selection and clears them even if the new Project fails to load", async () => {
	selectedProjectId = PROJECT_ID;
	selectedProjectRole = "read_only";
	const common = {
		project_id: PROJECT_ID,
		writer_id: "writer",
		source: "api" as const,
		evaluator: { name: "support", version: "v1" },
		created_at: "2026-01-01T00:00:00Z",
	};
	const list = vi.mocked(listTraceScores);
	list.mockResolvedValueOnce({
		items: [
			{
				...common,
				id: "one",
				target: {
					type: "observation",
					trace_id: VALID_ID,
					observation_id: "aaaaaaaaaaaaaaaa",
				},
				name: "compliant",
				value: { type: "boolean", value: false },
			},
		],
		next_cursor: "more",
	});
	const page = renderAt(VALID_ID);
	const resolveTrace = () =>
		act(() =>
			handleByTraceId
				.get(VALID_ID)!
				.callbacks!.onSnapshot({ observations: [] }),
		);
	resolveTrace();
	const panel = openScores();
	expect(await panel.findByText("false")).toBeVisible();
	fireEvent.click(panel.getByText("Provenance"));
	expect(panel.getByText("aaaaaaaaaaaaaaaa")).toBeVisible();
	list.mockResolvedValueOnce({
		items: [
			{
				...common,
				id: "two",
				target: { type: "trace", trace_id: VALID_ID },
				name: "correctness",
				value: { type: "numeric", value: 0 },
			},
		],
		next_cursor: null,
	});
	fireEvent.click(panel.getByRole("button", { name: "Load more scores" }));
	expect(await panel.findByText("0")).toBeVisible();
	expect(panel.getByText("compliant")).toBeVisible();
	expect(list).toHaveBeenLastCalledWith(
		{ project_id: PROJECT_ID, trace_id: VALID_ID, cursor: "more" },
		expect.any(AbortSignal),
	);
	list.mockRejectedValueOnce(new Error("private"));
	selectedProjectId = OTHER_PROJECT_ID;
	page.rerender(<TraceDetailPage />);
	expect(screen.queryByText("compliant")).toBeNull();
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(screen.queryByText("External scores")).toBeNull();
	resolveTrace();
	const failed = openScores();
	expect(
		await screen.findByText("Could not load external scores."),
	).toBeVisible();
	expect(failed.queryByRole("list")).toBeNull();
	expect(failed.queryByText(/No external scores yet/)).toBeNull();
	expect(screen.queryByText("private")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Retry scores" }));
	expect(await screen.findByText(/No external scores yet/)).toBeVisible();
});

describe("External scores in the observation inspector", () => {
	const first = "aaaaaaaaaaaaaaaa";
	const second = "bbbbbbbbbbbbbbbb";
	const list = vi.mocked(listTraceScores);
	const empty = { items: [], next_cursor: null };
	const score = (observation_id: string, name: string): ApiScore => ({
		id: name,
		name,
		project_id: PROJECT_ID,
		writer_id: "synthetic-writer",
		created_at: "2026-01-01T00:00:00Z",
		source: "api",
		evaluator: { name: "support", version: "v2" },
		target: { type: "observation", trace_id: VALID_ID, observation_id },
		value: { type: "categorical", value: "needs_review" },
	});
	const scope = { project_id: PROJECT_ID, trace_id: VALID_ID };
	const root = {
		...makeObservation({ observation_id: first, name: "question" }),
		...scope,
	};
	const child = {
		...makeObservation({
			observation_id: second,
			parent_observation_id: first,
			name: "answer",
		}),
		...scope,
	};
	function snapshot(
		observations: Array<Record<string, unknown>> = [root, child],
	) {
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({ observations }),
		);
	}
	function inspector() {
		return within(screen.getByTestId("observation-detail"));
	}
	beforeEach(() => {
		selectedProjectId = PROJECT_ID;
	});

	const firstPage = [
		root,
		...Array.from({ length: 6 }, (_, i) => ({
			...root,
			observation_id: `a${i}`.padEnd(16, "0"),
			parent_observation_id: first,
			name: `step-${i}`,
		})),
	];
	const targetPage = {
		trace: scope as TraceRow,
		observations: [child as ObservationRow],
	};
	function scoredTrace() {
		list.mockImplementation(async ({ observation_id }) =>
			observation_id === first
				? empty
				: { ...empty, items: [score(second, "resolution")] },
		);
		return renderAt(VALID_ID, first);
	}
	function expandScores() {
		fireEvent.click(
			inspector().getByRole("button", {
				name: "External scores for this observation",
				expanded: false,
			}),
		);
	}
	const viewButton = () =>
		openScores().findByRole("button", { name: /Open span/ });

	const presence = vi.mocked(getScorePresence);
	const mark = { name: "Has external scores" };
	const traceButton = { name: "Trace external scores" };
	it("separates Trace evidence from the root and child, revealing only explicit scored selections", async () => {
		presence.mockResolvedValue({
			trace_has_scores: true,
			observation_ids: [second],
		});
		list.mockImplementation(async ({ observation_id, target_type }) => ({
			...empty,
			items:
				target_type === "trace"
					? [
							{
								...score(first, "overall"),
								target: { type: "trace", trace_id: VALID_ID },
								value: { type: "numeric", value: 0 },
							},
						]
					: observation_id === second
						? [score(second, "resolution")]
						: [],
		}));
		renderAt(VALID_ID);
		snapshot();
		const trigger = await screen.findByRole("button", traceButton);
		expect(trigger).toHaveTextContent("External scores");
		expect(trigger).toHaveAttribute("aria-expanded", "false");
		const rootRow = screen.getByRole("treeitem", { name: /question/ });
		const step = screen.getByRole("treeitem", { name: /answer/ });
		expect(within(rootRow).queryByRole("img", mark)).toBeNull();
		expect(within(step).getByRole("img", mark).closest("button")).toBeNull();
		expect(step).toHaveAccessibleName(/Has external scores/);
		expect(within(step).getByRole("img", mark)).toHaveAttribute(
			"title",
			mark.name,
		);
		expect(
			within(step).getByTestId("waterfall-bar"),
		).toHaveAccessibleDescription(mark.name);
		expect(presence).toHaveBeenCalledExactlyOnceWith(
			{ ...scope, observation_ids: [first, second] },
			expect.any(AbortSignal),
		);
		expect(list).not.toHaveBeenCalled();
		trigger.focus();
		fireEvent.click(trigger);
		const trace = within(screen.getByRole("region", traceButton));
		expect(await trace.findByText("overall")).toBeVisible();
		expect(trace.getByText("0")).toBeVisible();
		expect(list).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ ...scope, target_type: "trace" }),
			expect.any(AbortSignal),
		);
		expect(trigger).toHaveFocus();
		fireEvent.click(trigger);
		expect(screen.queryByText("overall")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Tree" }));
		expect(within(step).getByRole("img", mark)).toBeVisible();
		expect(within(step).queryByRole("button")).toBeNull();
		rootRow.focus();
		fireEvent.keyDown(rootRow, { key: "ArrowDown" });
		expect(step).toHaveFocus();
		expect(list).toHaveBeenCalledTimes(1);
		fireEvent.keyDown(step, { key: "Enter" });
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(step).toHaveFocus();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(list).toHaveBeenLastCalledWith(
			expect.objectContaining({ ...scope, observation_id: second }),
			expect.any(AbortSignal),
		);
		fireEvent.click(rootRow);
		expect(inspector().queryByText("resolution")).toBeNull();
		expect(inspector().queryByText(/No external scores/)).toBeNull();
		expect(list).toHaveBeenCalledTimes(2);
		expandScores();
		expect(
			await inspector().findByText(/No external scores yet/),
		).toBeVisible();
	});

	it.each(["Waterfall", "Tree"])(
		"keeps both pages and focus when reselecting an unmarked span in %s",
		async (mode) => {
			presence.mockRejectedValue(new Error("unavailable"));
			list
				.mockResolvedValueOnce({
					items: Array.from({ length: 5 }, (_, i) =>
						score(second, `check-${i}`),
					),
					next_cursor: "next",
				})
				.mockResolvedValueOnce({ ...empty, items: [score(second, "older")] });
			renderAt(VALID_ID);
			snapshot();
			if (mode === "Tree")
				fireEvent.click(screen.getByRole("button", { name: "Tree" }));
			const row = screen.getByRole("treeitem", { name: /answer/ });
			const control =
				mode === "Tree" ? row : within(row).getByTestId("waterfall-bar");
			function select() {
				act(() => control.focus());
				if (mode === "Tree") fireEvent.keyDown(control, { key: "Enter" });
				else fireEvent.click(control);
			}
			select();
			expandScores();
			const more = await inspector().findByRole("button", {
				name: "Load more scores",
			});
			more.focus();
			fireEvent.click(more);
			expect(await inspector().findByText("older")).toBeVisible();
			expect(list).toHaveBeenLastCalledWith(
				{ ...scope, observation_id: second, cursor: "next" },
				expect.any(AbortSignal),
			);
			expect(presence).toHaveBeenCalled();
			expect(within(row).queryByRole("img", mark)).toBeNull();
			const disclosure = { name: "External scores for this observation" };

			mockedGetTraceDetail.mockResolvedValueOnce({
				...targetPage,
				observations: [{ ...child, name: "verified answer" } as ObservationRow],
			});
			act(() =>
				handleByTraceId.get(VALID_ID)!.callbacks!.onObservation({
					observation: { ...child, name: "retry" },
				}),
			);
			expect(
				await inspector().findByRole("heading", { name: "verified answer" }),
			).toBeVisible();
			expect(inspector().getByText("older")).toBeVisible();
			select();
			expect(control).toHaveFocus();
			expect(inspector().getByRole("button", disclosure)).toHaveAttribute(
				"aria-expanded",
				"true",
			);
			expect(inspector().getAllByRole("listitem")).toHaveLength(6);
			expect(inspector().getByText("older")).toBeVisible();
			await act(async () => {
				fireEvent.click(screen.getByRole("treeitem", { name: /question/ }));
			});
			expect(inspector().getByRole("button", disclosure)).toHaveAttribute(
				"aria-expanded",
				"false",
			);
			expect(inspector().queryByText("older")).toBeNull();
			expect(list).toHaveBeenCalledTimes(2);
		},
	);

	it("does not expand a scored initial root until explicitly selected, then respects collapse and reselection", async () => {
		presence.mockResolvedValue({
			trace_has_scores: false,
			observation_ids: [first],
		});
		list.mockResolvedValue({
			...empty,
			items: [
				{ ...score(first, "check"), value: { type: "boolean", value: false } },
			],
		});
		renderAt(VALID_ID);
		snapshot();
		await screen.findByRole("img", mark);
		expect(screen.queryByRole("button", traceButton)).toBeNull();
		expect(list).not.toHaveBeenCalled();
		const bar = screen.getByRole("button", {
			name: "Select question waterfall bar",
		});
		bar.focus();
		fireEvent.click(bar);
		expect(await inspector().findByText("false")).toBeVisible();
		expect(bar).toHaveFocus();
		expect(list).toHaveBeenCalledTimes(1);
		fireEvent.click(
			inspector().getByRole("button", {
				name: "External scores for this observation",
				expanded: true,
			}),
		);
		fireEvent.click(screen.getByTestId("refresh-trace"));
		await waitFor(() => expect(presence).toHaveBeenCalledTimes(2));
		expect(inspector().queryByText("false")).toBeNull();
		fireEvent.click(screen.getByRole("treeitem", { name: /question/ }));
		expect(
			inspector().getByRole("button", {
				name: "External scores for this observation",
			}),
		).toHaveAttribute("aria-expanded", "false");
		expect(list).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("treeitem", { name: /answer/ }));
		fireEvent.click(screen.getByRole("treeitem", { name: /question/ }));
		expect(await inspector().findByText("false")).toBeVisible();
	});

	it("rechecks an empty manual read that finishes after its span becomes marked", async () => {
		const pending =
			Promise.withResolvers<Awaited<ReturnType<typeof listTraceScores>>>();
		list.mockReturnValueOnce(pending.promise).mockResolvedValue({
			...empty,
			items: [score(first, "new-result")],
		});
		renderAt(VALID_ID);
		snapshot();
		expandScores();
		expect(inspector().getByText("Loading external scores…")).toBeVisible();
		presence.mockResolvedValue({
			trace_has_scores: false,
			observation_ids: [first],
		});
		fireEvent.click(screen.getByTestId("refresh-trace"));
		await screen.findByRole("img", mark);
		fireEvent.click(screen.getByRole("treeitem", { name: /question/ }));
		expect(list).toHaveBeenCalledTimes(1);
		await act(async () => pending.resolve(empty));
		expect(await inspector().findByText("new-result")).toBeVisible();
		expect(list).toHaveBeenCalledTimes(2);
		expect(list).toHaveBeenLastCalledWith(
			expect.objectContaining({ ...scope, observation_id: first }),
			expect.any(AbortSignal),
		);
	});

	it.each(["trace", "project"])(
		"rejects late presence after changing %s and unrequested IDs even with matching span names",
		async (change) => {
			const pending =
				Promise.withResolvers<Awaited<ReturnType<typeof getScorePresence>>>();
			presence.mockReturnValueOnce(pending.promise).mockResolvedValue({
				trace_has_scores: true,
				observation_ids: [second],
			});
			const page = renderAt(VALID_ID);
			snapshot();
			await waitFor(() => expect(presence).toHaveBeenCalledTimes(1));
			const id = change === "trace" ? "c".repeat(32) : VALID_ID;
			if (change === "project") selectedProjectId = OTHER_PROJECT_ID;
			setRoute(id);
			page.rerender(<TraceDetailPage />);
			expect(presence.mock.calls[0]![1].aborted).toBe(true);
			const current = { ...root, project_id: selectedProjectId, trace_id: id };
			const callbacks = handleByTraceId.get(id)!.callbacks!;
			act(() => callbacks.onSnapshot({ observations: [current, child] }));
			expect(screen.queryByTestId("span-row")).toBeNull();
			expect(presence).toHaveBeenCalledTimes(1);
			act(() => callbacks.onSnapshot({ observations: [current] }));
			await waitFor(() => expect(presence).toHaveBeenCalledTimes(2));
			expect(presence).toHaveBeenLastCalledWith(
				{
					project_id: selectedProjectId,
					trace_id: id,
					observation_ids: [first],
				},
				expect.any(AbortSignal),
			);
			await act(async () =>
				pending.resolve({ trace_has_scores: true, observation_ids: [first] }),
			);
			expect(screen.queryByRole("img", mark)).toBeNull();
			expect(screen.queryByRole("button", traceButton)).toBeNull();
			expect(list).not.toHaveBeenCalled();
		},
	);

	it("batches streamed IDs, checks a selected distant target and never enumerates score pages", async () => {
		const steps = Array.from({ length: 240 }, (_, i) => ({
			...child,
			observation_id: i.toString(16).padStart(16, "0"),
			name: `step-${i}`,
		}));
		const distant = steps.at(-1)!;
		presence.mockImplementation(async ({ observation_ids }) => ({
			trace_has_scores: false,
			observation_ids: observation_ids.filter(
				(id) => id === distant.observation_id,
			),
		}));
		list.mockResolvedValue({
			...empty,
			items: [score(distant.observation_id, "late")],
		});
		renderAt(VALID_ID);
		snapshot([root, ...steps]);
		await waitFor(() => expect(presence).toHaveBeenCalledTimes(1));
		expect(presence.mock.calls[0]![0].observation_ids).toHaveLength(100);
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: scope as TraceRow,
			observations: steps.slice(0, 5) as ObservationRow[],
		});
		for (const row of steps.slice(0, 5))
			act(() =>
				handleByTraceId
					.get(VALID_ID)!
					.callbacks!.onObservation({ observation: row }),
			);
		expect(list).not.toHaveBeenCalled();
		fireEvent.click(screen.getByText(distant.name));
		expect(await inspector().findByText("late")).toBeVisible();
		expect(presence).toHaveBeenCalledTimes(2);
		expect(presence.mock.calls[1]![0].observation_ids).toContain(
			distant.observation_id,
		);
		expect(
			presence.mock.calls[1]![0].observation_ids.length,
		).toBeLessThanOrEqual(100);
		expect(list).toHaveBeenCalledTimes(1);
	});

	it("puts metadata and Waterfall first and only reads scores on demand", async () => {
		const items = Array.from({ length: 5 }, (_, i) =>
			score(second, `check-${i}`),
		);
		list.mockResolvedValue({ ...empty, items });
		selectedProjectId = null;
		const page = renderAt(VALID_ID);
		snapshot();
		expect(screen.queryByText("External scores")).toBeNull();
		selectedProjectId = PROJECT_ID;
		page.rerender(<TraceDetailPage />);
		expect(screen.queryByText("External scores")).toBeNull();
		snapshot();
		const header = screen.getByTestId("trace-header");
		const trigger = within(header).getByRole("button", {
			name: "All external scores",
		});
		expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
		expect(within(header).getByTestId("trace-summary")).toBeVisible();
		expect(screen.getByRole("button", { name: "Waterfall" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(screen.getAllByTestId("waterfall-bar")).toHaveLength(2);
		const disclosure = inspector().getByRole("button", {
			name: "External scores for this observation",
			expanded: false,
		});
		expect(
			inspector()
				.getByTestId("detail-overview")
				.compareDocumentPosition(disclosure) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(screen.queryByText(/check-/)).toBeNull();
		expect(list).not.toHaveBeenCalled();
		const panel = openScores();
		expect(await panel.findAllByRole("listitem")).toHaveLength(5);
		expect(list).toHaveBeenCalledExactlyOnceWith(
			{ ...scope, observation_id: undefined, cursor: undefined },
			expect.any(AbortSignal),
		);
		expect(
			panel.getByRole("button", { name: "Close external scores" }),
		).toHaveFocus();
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		expect(trigger).toHaveFocus();
		expect(screen.queryByText(/check-/)).toBeNull();
		expect(disclosure).toHaveAttribute("aria-expanded", "false");
	});

	it("cancels a pending jump on dismissal and fences its result across immediate reopen", async () => {
		const delayed =
			Promise.withResolvers<Awaited<ReturnType<typeof getTraceDetail>>>();
		mockedGetTraceDetail.mockReturnValueOnce(delayed.promise);
		scoredTrace();
		snapshot([root]);
		const open = await viewButton();
		fireEvent.click(open);
		expect(open).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByText("Loading observation…")).toHaveAttribute(
			"role",
			"status",
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Close external scores" }),
		);
		expect(mockedGetTraceDetail.mock.calls[0]![2]?.aborted).toBe(true);
		expect(
			screen.getByRole("button", { name: "All external scores" }),
		).toHaveFocus();
		const current = await viewButton();
		current.focus();
		await act(async () => delayed.resolve(targetPage));
		expect(current).toHaveFocus();
		expect(screen.queryByText("Loading observation…")).toBeNull();
		expect(screen.queryByText("answer")).toBeNull();
		expect(
			inspector().getByRole("heading", { name: "question" }),
		).toBeVisible();
	});

	it("opens the exact loaded score target from a closed inspector without losing tree state or reapplying ?span", async () => {
		scoredTrace();
		snapshot();
		fireEvent.click(screen.getByRole("button", { name: "Tree" }));
		fireEvent.change(screen.getByTestId("trace-search"), {
			target: { value: "question" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
		expect(screen.queryByRole("treeitem", { name: /answer/ })).toBeNull();
		fireEvent.click(
			inspector().getByRole("button", { name: "Close inspector" }),
		);
		const button = await viewButton();
		expect(button).toHaveAccessibleDescription(`Observation ${second}`);
		fireEvent.click(button);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(inspector().getByRole("heading", { name: "answer" })).toHaveFocus();
		expect(inspector().queryByText("resolution")).toBeNull();
		expandScores();
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(screen.getByRole("treeitem", { name: /answer/ })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		expect(screen.getByRole("button", { name: "Tree" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(screen.getByTestId("trace-search")).toHaveValue("question");
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		expect(
			screen.getByRole("button", { name: "All external scores" }),
		).toHaveFocus();
	});

	it("does not let a pending workspace focus steal a quick score reopen", async () => {
		scoredTrace();
		snapshot();
		const view = await viewButton();
		const close = inspector().getByRole("button", { name: "Close inspector" });
		act(() => {
			close.click();
			view.click();
		});
		expandScores();
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(inspector().getByRole("heading", { name: "answer" })).toHaveFocus();
	});

	it("refreshes a previously empty inspector when a new score targets the already selected row", async () => {
		renderAt(VALID_ID);
		snapshot();
		expandScores();
		expect(
			await inspector().findByText(/No external scores yet/),
		).toBeVisible();
		const panel = openScores();
		expect(await panel.findByText(/No external scores yet/)).toBeVisible();
		list.mockResolvedValue({ ...empty, items: [score(first, "new-result")] });
		fireEvent.click(panel.getByRole("button", { name: "Refresh scores" }));
		fireEvent.click(await panel.findByRole("button", { name: /Open span/ }));
		expect(await inspector().findByText("new-result")).toBeVisible();
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
	});

	it("opens the newest live version if the target arrives while its lookup is pending", async () => {
		const delayed =
			Promise.withResolvers<Awaited<ReturnType<typeof getTraceDetail>>>();
		mockedGetTraceDetail
			.mockReturnValueOnce(delayed.promise)
			.mockResolvedValueOnce({
				trace: { ...scope, name: "new summary" } as TraceRow,
				observations: [{ ...child, name: "latest answer" } as ObservationRow],
			});
		scoredTrace();
		snapshot([root]);
		fireEvent.click(await viewButton());
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onObservation({
				observation: { ...child, name: "losing copy" },
			}),
		);
		await waitFor(() =>
			expect(screen.getByTestId("span-tree")).toHaveTextContent(
				"latest answer",
			),
		);
		expect(mockedGetTraceDetail).toHaveBeenLastCalledWith(VALID_ID, {
			project_id: PROJECT_ID,
			observation_ids: [second],
			signal: expect.any(AbortSignal),
		});
		await act(async () => delayed.resolve(targetPage));
		expect(screen.getByTestId("trace-name")).toHaveTextContent("new summary");
		expandScores();
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(
			inspector().getByRole("heading", { name: "latest answer" }),
		).toHaveFocus();
	});

	it("does not reuse a provisional live copy as retained score detail", async () => {
		scoredTrace();
		snapshot([root]);
		const view = await viewButton();
		mockedGetTraceDetail.mockResolvedValueOnce(targetPage);
		vi.useFakeTimers();
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onObservation({
				observation: { ...child, name: "losing copy" },
			}),
		);
		await act(async () => {
			fireEvent.click(view);
		});
		expect(mockedGetTraceDetail).toHaveBeenCalledExactlyOnceWith(
			VALID_ID,
			{ project_id: PROJECT_ID, observation_id: second },
			expect.any(AbortSignal),
		);
		expect(inspector().getByRole("heading", { name: "answer" })).toHaveFocus();
		expect(screen.getByTestId("span-tree")).not.toHaveTextContent(
			"losing copy",
		);
	});

	it("keeps the exact winner when an older continuation arrives after a score jump", async () => {
		let finish!: (page: Awaited<ReturnType<typeof getTraceDetail>>) => void;
		mockedGetTraceDetail
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			)
			.mockResolvedValueOnce({
				...targetPage,
				trace: { ...scope, name: "current summary" } as TraceRow,
			});
		scoredTrace();
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: firstPage,
				snapshot_truncated: true,
				next_cursor: "more",
			}),
		);
		fireEvent.click(screen.getByText("Load remaining observations"));
		fireEvent.click(await viewButton());
		expect(
			await inspector().findByRole("heading", { name: "answer" }),
		).toHaveFocus();
		await act(async () =>
			finish({
				trace: { ...scope, name: "older summary" } as TraceRow,
				observations: [
					{ ...child, name: "older answer" } as ObservationRow,
					{
						...child,
						observation_id: "c".repeat(16),
						name: "sibling",
					} as ObservationRow,
				],
			}),
		);
		expect(screen.getByTestId("trace-name")).toHaveTextContent(
			"current summary",
		);
		expect(inspector().getByRole("heading", { name: "answer" })).toHaveFocus();
		expect(screen.getByTestId("span-tree")).toHaveTextContent("sibling");
		expect(screen.queryByText("Load remaining observations")).toBeNull();
	});

	it("loads compact targets even after another page was expanded, then reuses their retained detail", async () => {
		scoredTrace();
		snapshot(firstPage);
		const handle = handleByTraceId.get(VALID_ID)!;
		act(() => {
			handle.callbacks!.onObservation({
				observation: { ...child, name: "excerpt" },
				detail_omitted: true,
			});
			// Isolate manual navigation from the scheduled live lookup.
			handle.setPaused(true);
		});
		mockedGetTraceDetail
			.mockResolvedValueOnce({
				...targetPage,
				observations: firstPage as ObservationRow[],
				next_cursor: "more",
			})
			.mockResolvedValueOnce(targetPage);
		fireEvent.click(
			screen.getByRole("button", { name: "Load full trace details" }),
		);
		await screen.findByRole("button", { name: "Load remaining observations" });
		fireEvent.click(await viewButton());
		expect(mockedGetTraceDetail).toHaveBeenLastCalledWith(
			VALID_ID,
			{ project_id: PROJECT_ID, observation_id: second },
			expect.any(AbortSignal),
		);
		expect(
			await screen.findByRole("heading", { name: "answer" }),
		).toHaveFocus();
		fireEvent.click(await viewButton());
		expandScores();
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(2);
	});

	it("retries a failed lookup, rejects mismatched detail and preserves the bounded continuation", async () => {
		scoredTrace();
		act(() =>
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: firstPage,
				snapshot_truncated: true,
				next_cursor: "more-rows",
			}),
		);
		fireEvent.click(
			inspector().getByRole("button", { name: "Close inspector" }),
		);
		mockedGetTraceDetail
			.mockRejectedValueOnce(new Error("private"))
			.mockResolvedValueOnce({
				...targetPage,
				observations: [
					{
						...targetPage.observations[0]!,
						project_id: OTHER_PROJECT_ID,
						name: "wrong",
					},
				],
			})
			.mockResolvedValueOnce(targetPage);
		fireEvent.click(await viewButton());
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not load observation.",
		);
		expect(mockedGetTraceDetail).toHaveBeenCalledWith(
			VALID_ID,
			{ project_id: PROJECT_ID, observation_id: second },
			expect.any(AbortSignal),
		);
		expect(screen.queryByTestId("observation-detail")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /Retry observation/ }));
		expect(await screen.findByText(/Observation unavailable/)).toHaveAttribute(
			"role",
			"status",
		);
		expect(screen.queryByText("wrong")).toBeNull();
		expect(screen.queryByTestId("observation-detail")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /Retry observation/ }));
		expect(
			await screen.findByRole("heading", { name: "answer" }),
		).toHaveFocus();
		expandScores();
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(3);
		mockedGetTraceDetail.mockResolvedValueOnce(targetPage);
		fireEvent.click(
			screen.getByRole("button", { name: "Load remaining observations" }),
		);
		expect(mockedGetTraceDetail).toHaveBeenLastCalledWith(VALID_ID, {
			project_id: PROJECT_ID,
			cursor: "more-rows",
			signal: expect.any(AbortSignal),
		});
		await waitFor(() =>
			expect(screen.queryByText(/live snapshot is safely limited/)).toBeNull(),
		);
		expect(inspector().getByRole("heading", { name: "answer" })).toBeVisible();
	});

	it.each([{ trace_id: "f".repeat(32) }, { observation_id: first }])(
		"rejects a retained observation with mismatched %o",
		async (wrong) => {
			scoredTrace();
			snapshot([root]);
			mockedGetTraceDetail.mockResolvedValueOnce({
				...targetPage,
				observations: [{ ...targetPage.observations[0]!, ...wrong }],
			});
			fireEvent.click(await viewButton());
			expect(await screen.findByText(/Observation unavailable/)).toBeVisible();
			expect(
				inspector().getByRole("heading", { name: "question" }),
			).toBeVisible();
			expect(screen.queryByRole("treeitem", { name: /answer/ })).toBeNull();
		},
	);

	it("keeps the score but does not open a missing observation", async () => {
		scoredTrace();
		snapshot([root]);
		mockedGetTraceDetail.mockRejectedValueOnce(
			new ApiError(404, "NOT_FOUND", "private"),
		);
		fireEvent.click(await viewButton());
		expect(await screen.findByText(/Observation unavailable/)).toHaveAttribute(
			"role",
			"status",
		);
		expect(
			inspector().getByRole("heading", { name: "question" }),
		).toBeVisible();
		expect(screen.getByText("resolution")).toBeVisible();
		expect(screen.queryByText("private")).toBeNull();
	});

	it.each(["row", "trace", "Project", "snapshot", "Project authority"])(
		"cancels a pending target when changing %s and ignores its late completion",
		async (change) => {
			const delayed =
				Promise.withResolvers<Awaited<ReturnType<typeof getTraceDetail>>>();
			mockedGetTraceDetail.mockReturnValueOnce(delayed.promise);
			const page = scoredTrace();
			snapshot([root]);
			fireEvent.click(await viewButton());
			expect(screen.getByText("Loading observation…")).toBeVisible();
			const signal = mockedGetTraceDetail.mock.calls[0]![2];
			if (change === "row")
				fireEvent.click(screen.getByRole("treeitem", { name: /question/ }));
			else if (change === "snapshot") snapshot([root]);
			else {
				if (change === "trace") setRoute("f".repeat(32));
				else if (change === "Project") selectedProjectId = OTHER_PROJECT_ID;
				else projectLoading = true;
				page.rerender(<TraceDetailPage />);
			}
			expect(signal?.aborted).toBe(true);
			if (projectLoading) {
				expect(presence.mock.calls[0]![1].aborted).toBe(true);
				projectLoading = false;
				page.rerender(<TraceDetailPage />);
			}
			await act(async () => delayed.resolve(targetPage));
			expect(screen.queryByText("answer")).toBeNull();
			expect(screen.queryByText("Loading observation…")).toBeNull();
		},
	);

	it("loads the selected row independently, cancelling a delayed previous result", async () => {
		const delayed =
			Promise.withResolvers<Awaited<ReturnType<typeof listTraceScores>>>();
		list.mockImplementation(async ({ observation_id }) => {
			if (!observation_id) return empty;
			if (observation_id === first) return delayed.promise;
			return { ...empty, items: [score(second, "resolution")] };
		});
		renderAt(VALID_ID);
		snapshot();
		expandScores();
		expect(inspector().getByText("Loading external scores…")).toHaveAttribute(
			"role",
			"status",
		);
		const pending = list.mock.calls.at(-1)![1];
		fireEvent.click(screen.getByRole("treeitem", { name: /answer/ }));
		expandScores();
		expect(await inspector().findByText("resolution")).toBeVisible();
		expect(list).toHaveBeenLastCalledWith(
			{
				project_id: PROJECT_ID,
				trace_id: VALID_ID,
				observation_id: second,
				cursor: undefined,
			},
			expect.any(AbortSignal),
		);
		expect(pending.aborted).toBe(true);
		await act(async () =>
			delayed.resolve({ ...empty, items: [score(first, "late")] }),
		);
		expect(inspector().queryByText("late")).toBeNull();
		expect(inspector().getByText("needs_review")).toBeVisible();
		expect(inspector().getByText("categorical")).toBeVisible();
		expect(inspector().getByText("support · v2")).toBeVisible();
		fireEvent.click(inspector().getByText("Provenance"));
		expect(inspector().getByText("synthetic-writer")).toBeVisible();
		expect(
			inspector().getByText("2026-01-01T00:00:00Z", { selector: "time" }),
		).toBeVisible();
		expect(inspector().queryByRole("button", { name: /Open span/ })).toBeNull();
	});

	it("refreshes an empty selection, retries errors and paginates beyond five scoped scores", async () => {
		renderAt(VALID_ID);
		snapshot();
		expandScores();
		const detail = inspector();
		expect(
			await detail.findByText("No external scores yet for this observation."),
		).toBeVisible();
		list.mockRejectedValueOnce(new Error("private"));
		fireEvent.click(detail.getByRole("button", { name: "Refresh scores" }));
		expect(await detail.findByRole("alert")).toHaveTextContent(
			"Could not load external scores.",
		);
		list.mockResolvedValueOnce({
			items: Array.from({ length: 5 }, (_, index) =>
				score(first, `marker-${index}`),
			),
			next_cursor: "scoped",
		});
		fireEvent.click(detail.getByRole("button", { name: "Retry scores" }));
		list.mockRejectedValueOnce(new Error("unavailable"));
		const more = await detail.findByRole("button", {
			name: "Load more scores",
		});
		more.focus();
		fireEvent.click(more);
		list.mockResolvedValueOnce({ ...empty, items: [score(first, "oldest")] });
		const retry = await detail.findByRole("button", { name: "Retry scores" });
		expect(retry).toHaveFocus();
		expect(detail.getAllByRole("listitem")).toHaveLength(5);
		fireEvent.click(retry);
		expect(await detail.findByText("oldest")).toBeVisible();
		expect(list).toHaveBeenLastCalledWith(
			{
				project_id: PROJECT_ID,
				trace_id: VALID_ID,
				observation_id: first,
				cursor: "scoped",
			},
			expect.any(AbortSignal),
		);
		expect(detail.getAllByRole("listitem")).toHaveLength(6);
		expect(
			detail.queryByRole("button", { name: "Load more scores" }),
		).toBeNull();
	});
});

describe("TraceDetailPage — feedback project readiness", () => {
	it("does not accept a comment that project restoration would discard", async () => {
		const { rerender } = renderAt(VALID_ID);

		expect(screen.getByLabelText("Comment")).toBeDisabled();
		expect(
			screen.getByRole("button", { name: "Thumbs up trace" }),
		).toBeDisabled();
		expect(
			screen.getByRole("button", { name: "Thumbs down trace" }),
		).toBeDisabled();

		selectedProjectId = PROJECT_ID;
		rerender(<TraceDetailPage />);

		await waitFor(() => expect(screen.getByLabelText("Comment")).toBeEnabled());
		fireEvent.input(screen.getByLabelText("Comment"), {
			target: { value: "Helpful first-pass trace" },
		});
		rerender(<TraceDetailPage />);
		expect(screen.getByLabelText("Comment")).toHaveValue(
			"Helpful first-pass trace",
		);
	});
});

describe("TraceDetailPage — invalid id gate", () => {
	it("renders the 'Trace not found' placeholder for an invalid id and never opens the SSE", async () => {
		renderAt("not-hex");

		await waitFor(() => {
			expect(screen.getByTestId("trace-not-found")).toBeInTheDocument();
		});

		expect(screen.getByText(/Trace not found/i)).toBeInTheDocument();

		// The mock registry should be empty for invalid ids because the page
		// returns before calling `useTraceStream`.
		expect(handleByTraceId.has("not-hex")).toBe(false);
	});
});

describe("TraceDetailPage — ?span= deep-link", () => {
	const rootId = "a".repeat(16);
	const childId = "9345678901234567";
	const root = makeObservation({ observation_id: rootId });
	const child = makeObservation({
		observation_id: childId,
		parent_observation_id: rootId,
		name: "reported child",
	});

	function expectSelection(id: string) {
		expect(screen.getByRole("treeitem", { selected: true })).toHaveAttribute(
			"data-observation-id",
			id,
		);
		expect(screen.getByTestId("observation-detail")).toHaveAttribute(
			"data-observation-id",
			id,
		);
	}

	it("selects a later page once, preserves user selection on updates and re-arms on navigation", async () => {
		selectedProjectId = PROJECT_ID;
		const span = `%22${childId}%22`;
		const { rerender } = renderAt(VALID_ID, span);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		await act(async () => {
			callbacks.onSnapshot({
				observations: [root],
				snapshot_truncated: true,
				next_cursor: "later-page",
			});
		});
		expectSelection(rootId);
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID } as TraceRow,
			observations: [child as unknown as ObservationRow],
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Load remaining observations" }),
		);
		await waitFor(() => expectSelection(childId));
		expect(mockedGetTraceDetail).toHaveBeenCalledExactlyOnceWith(VALID_ID, {
			project_id: PROJECT_ID,
			cursor: "later-page",
			signal: expect.any(AbortSignal),
		});

		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Select root waterfall bar" }),
			);
		});
		expectSelection(rootId);
		await act(async () => callbacks.onObservation({ observation: child }));
		expectSelection(rootId);

		async function visit(target: string, key: string) {
			setRoute(VALID_ID, target, key);
			await act(async () => rerender(<TraceDetailPage />));
		}
		await visit(span, "new-entry");
		expectSelection(childId);
		await visit(rootId, "root");
		expectSelection(rootId);
		await visit(span, "new-entry");
		expectSelection(childId);
	});

	it("lets a user choice supersede a pending link only in the current Project", async () => {
		selectedProjectId = PROJECT_ID;
		const { rerender } = renderAt(VALID_ID, childId);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		await act(async () => callbacks.onSnapshot({ observations: [root] }));
		fireEvent.click(screen.getByRole("treeitem"));
		await act(async () => callbacks.onObservation({ observation: child }));
		expectSelection(rootId);

		selectedProjectId = OTHER_PROJECT_ID;
		rerender(<TraceDetailPage />);
		expect(projectIdByTraceId.get(VALID_ID)).toBe(OTHER_PROJECT_ID);
		expect(screen.queryByRole("treeitem")).not.toBeInTheDocument();
		expect(screen.queryByTestId("observation-detail")).not.toBeInTheDocument();
		await act(async () => {
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: [root, child],
			});
		});
		expectSelection(childId);
	});

	it("falls back to the root if a complete reconnect snapshot replaces the linked live row", async () => {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID, childId);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		await act(async () => callbacks.onObservation({ observation: child }));
		expect(screen.queryByRole("treeitem")).not.toBeInTheDocument();
		await act(async () => {
			callbacks.onSnapshot({ observations: [root] });
			callbacks.onObservation({ observation: child });
		});
		expectSelection(childId);
		await act(async () => callbacks.onSnapshot({ observations: [root] }));
		expectSelection(rootId);
		await act(async () => callbacks.onObservation({ observation: child }));
		expect(screen.getAllByRole("treeitem")).toHaveLength(2);
		expectSelection(rootId);
	});

	it("auto-selects the observation whose id matches ?span= once the snapshot arrives", async () => {
		// The spans-tab row click navigates with `?span=<observation_id>`.
		// The trace detail page resolves it to the matching observation via a
		// `React.useEffect` keyed on the search string. This test reproduces
		// that wiring by setting the mocked `useLocation().searchStr` before
		// rendering and then asserting both the detail panel and the span row
		// flip into the selected state.
		const SPAN_TARGET_ID = "e".repeat(32);
		const ROOT_ID = "f".repeat(32);

		renderAt(VALID_ID, SPAN_TARGET_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					// Root observation present — without the deep-link, the page would
					// select this as the default selection on mount.
					makeObservation({ observation_id: ROOT_ID, name: "root" }),
					// Non-root observation that the ?span= should target.
					makeObservation({
						observation_id: SPAN_TARGET_ID,
						parent_observation_id: ROOT_ID,
						name: "deep-link-target",
						input_text: "TARGET_INPUT",
					}),
					// Sibling observation that should NOT be selected.
					makeObservation({
						observation_id: "9".repeat(32),
						parent_observation_id: ROOT_ID,
						name: "not-me",
					}),
				],
			});
		});

		// 1. The detail panel renders the deep-link target (not the root), proving
		//    the `?span=` selector won the default-selection race.
		const detail = await screen.findByTestId("observation-detail");
		expect(detail).toHaveAttribute("data-observation-id", SPAN_TARGET_ID);
		fireEvent.click(screen.getByRole("tab", { name: /Input/i }));
		expect(screen.getByTestId("detail-input")).toHaveTextContent(
			/TARGET_INPUT/,
		);

		// 2. The matching span row carries the deterministic `data-selected`
		//    attribute; the other rows do not. Three snapshot rows ⇒ use the
		//    plural query.
		const rows = await screen.findAllByTestId("span-row");
		expect(rows).toHaveLength(3);
		const matching = rows.find(
			(r) => r.getAttribute("data-observation-id") === SPAN_TARGET_ID,
		);
		expect(matching).toBeDefined();
		expect(matching!).toHaveAttribute("data-selected", "true");

		const rootRow = rows.find(
			(r) => r.getAttribute("data-observation-id") === ROOT_ID,
		);
		expect(rootRow).toBeDefined();
		expect(rootRow!).toHaveAttribute("data-selected", "false");

		const otherRow = rows.find(
			(r) => r.getAttribute("data-observation-id") === "9".repeat(32),
		);
		expect(otherRow).toBeDefined();
		expect(otherRow!).toHaveAttribute("data-selected", "false");
	});
});

describe("TraceDetailPage — snapshot + live observations", () => {
	it("passes the selected project to the trace detail stream", async () => {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		expect(projectIdByTraceId.get(VALID_ID)).toBe(PROJECT_ID);
	});

	it("hides trace and observation feedback controls from read-only project users", async () => {
		selectedProjectId = PROJECT_ID;
		selectedProjectRole = "read_only";
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		await act(async () => {
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: [makeObservation()],
			});
		});

		expect(screen.queryByLabelText("Thumbs up trace")).not.toBeInTheDocument();
		expect(
			screen.queryByLabelText("Thumbs up Observation"),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Add to dataset" }),
		).not.toBeInTheDocument();
	});

	it("clears the prior project's snapshot and observation feedback controls before the new snapshot arrives", async () => {
		selectedProjectId = PROJECT_ID;
		const page = renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		await act(async () => {
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: [
					makeObservation({
						observation_id: "a".repeat(32),
						name: "first-project-observation",
					}),
				],
			});
		});
		expect(
			screen.getAllByText("first-project-observation").length,
		).toBeGreaterThan(0);
		expect(screen.getByLabelText("Thumbs up Observation")).toBeInTheDocument();

		selectedProjectId = OTHER_PROJECT_ID;
		page.rerender(<TraceDetailPage />);

		await waitFor(() =>
			expect(projectIdByTraceId.get(VALID_ID)).toBe(OTHER_PROJECT_ID),
		);
		expect(screen.queryAllByText("first-project-observation")).toHaveLength(0);
		expect(
			screen.queryByLabelText("Thumbs up Observation"),
		).not.toBeInTheDocument();
	});

	it("uses the snapshot observations without a REST fallback", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				trace: { trace_id: VALID_ID, name: "trace snapshot name" } as TraceRow,
				observations: [makeObservation({ name: "observation fallback name" })],
			});
		});

		expect(screen.getByTestId("trace-name")).toHaveTextContent(
			"trace snapshot name",
		);
		expect(handleByTraceId.size).toBe(1);
	});

	it("coalesces live updates in the selected Project, keeps the cursor and ignores stale refreshes", async () => {
		selectedProjectId = PROJECT_ID;
		const { rerender } = renderAt(VALID_ID);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		const trace = {
			trace_id: VALID_ID,
			project_id: PROJECT_ID,
			name: "initial",
			start_time: "2026-01-01 00:00:00",
			status: "ok",
			duration_ms: 100,
		} as TraceRow;
		const winner = {
			...makeObservation({ observation_id: "1".repeat(16) }),
			project_id: PROJECT_ID,
			trace_id: VALID_ID,
		} as unknown as ObservationRow;
		const correction = { ...winner, name: "losing copy", status: "error" };
		act(() =>
			callbacks.onSnapshot({
				trace,
				observations: [{ ...winner }],
				snapshot_truncated: true,
				next_cursor: "page-two",
			}),
		);
		const comment = within(screen.getByTestId("trace-header")).getByLabelText(
			"Comment",
		);
		fireEvent.input(comment, { target: { value: "unsaved feedback" } });
		vi.useFakeTimers();
		act(() => {
			callbacks.onObservation({
				observation: { ...correction, project_id: OTHER_PROJECT_ID },
			});
			callbacks.onObservation({
				observation: { ...correction, trace_id: "e".repeat(32) },
			});
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
		expect(screen.getByTestId("span-row")).not.toHaveTextContent("losing copy");
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: {
				...trace,
				name: "canonical",
				status: "error",
				duration_ms: 3000,
				start_time: "2025-12-31T23:59:58.000Z",
			},
			observations: [winner],
		});
		act(() => {
			for (let i = 0; i < 40; i++)
				callbacks.onObservation({ observation: correction });
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(1);
		expect(mockedGetTraceDetail).toHaveBeenCalledWith(VALID_ID, {
			project_id: PROJECT_ID,
			observation_ids: [winner.observation_id],
			signal: expect.any(AbortSignal),
		});
		expect(screen.getByTestId("trace-name")).toHaveTextContent("canonical");
		expect(screen.getByTestId("trace-summary")).toHaveTextContent("3.00 s");
		expect(screen.getByTitle("2025-12-31T23:59:58.000Z")).toBeInTheDocument();
		expect(screen.getByTestId("trace-summary-status")).toHaveTextContent(
			"Error",
		);
		expect(screen.getByTestId("span-row")).toHaveTextContent("root");
		expect(comment).toHaveValue("unsaved feedback");
		expect(
			screen.getByRole("button", { name: "Load remaining observations" }),
		).toBeEnabled();
		let finish!: (page: Awaited<ReturnType<typeof getTraceDetail>>) => void;
		mockedGetTraceDetail.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		act(() => callbacks.onObservation({ observation: correction }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		const { signal } = mockedGetTraceDetail.mock.calls[1]![1];
		expect(signal?.aborted).toBe(false);
		selectedProjectId = OTHER_PROJECT_ID;
		rerender(<TraceDetailPage />);
		expect(signal?.aborted).toBe(true);
		await act(async () => {
			finish({ trace, observations: [winner] });
		});
		expect(screen.getByTestId("trace-name")).not.toHaveTextContent("initial");
		expect(screen.queryByTestId("span-row")).not.toBeInTheDocument();
	});

	it("bounds distinct live IDs, never inserts unverified off-page copies, and offers a fresh start on overflow", async () => {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		const trace = { trace_id: VALID_ID, project_id: PROJECT_ID } as TraceRow;
		const snapshot = {
			trace,
			observations: [makeObservation()],
			snapshot_truncated: true,
			next_cursor: "next",
		};
		const ids = Array.from({ length: 100 }, (_, i) =>
			(i + 1).toString(16).padStart(16, "0"),
		);
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace,
			observations: ids.slice(0, 7).map(
				(observation_id) =>
					makeObservation({
						observation_id,
						name: "verified",
					}) as unknown as ObservationRow,
			),
		});
		vi.useFakeTimers();
		act(() => {
			callbacks.onSnapshot(snapshot);
			for (const observation_id of ids)
				callbacks.onObservation({
					observation: makeObservation({
						observation_id,
						name: "unverified",
						status: "error",
					}),
				});
		});
		expect(screen.getAllByTestId("span-row")).toHaveLength(1);
		expect(screen.getByTestId("trace-summary")).not.toHaveTextContent(
			"error in loaded",
		);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5000);
		});
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(1);
		expect(mockedGetTraceDetail.mock.calls[0]?.[1]).toMatchObject({
			project_id: PROJECT_ID,
			observation_ids: ids.slice(0, 7),
		});
		expect(screen.getAllByTestId("span-row")).toHaveLength(8);
		expect(screen.getByTestId("span-tree")).not.toHaveTextContent("unverified");
		expect(screen.getByRole("alert")).toHaveTextContent(
			"reload from the first page",
		);
		fireEvent.click(screen.getByTestId("refresh-trace"));
		await act(async () => callbacks.onSnapshot(snapshot));
		expect(screen.getAllByTestId("span-row")).toHaveLength(1);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("retains a truncated snapshot cursor and offers to load later pages", async () => {
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));

		await act(async () => {
			handleByTraceId.get(VALID_ID)!.callbacks!.onSnapshot({
				observations: [makeObservation({ name: "first-page" })],
				snapshot_truncated: true,
				next_cursor: "later-page",
			});
		});

		expect(
			screen.getByRole("button", { name: "Load remaining observations" }),
		).toBeInTheDocument();
	});

	for (const source of ["snapshot", "live"] as const) {
		it(`loads full retained detail through Project-scoped REST after a compact ${source}`, async () => {
			selectedProjectId = PROJECT_ID;
			const full = {
				...makeObservation(),
				otlp: { schema_version: 1, events: [{ name: "full-retained-event" }] },
			} as unknown as ObservationRow;
			mockedGetTraceDetail.mockResolvedValueOnce({
				trace: { trace_id: VALID_ID } as TraceRow,
				observations: [full],
				next_cursor: "rest-continuation",
			});
			renderAt(VALID_ID);
			await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
			await act(async () => {
				const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
				callbacks.onSnapshot({
					observations: [makeObservation()],
					detail_omitted: source === "snapshot",
				});
				if (source === "live")
					callbacks.onObservation({
						observation: makeObservation(),
						detail_omitted: true,
					});
			});
			fireEvent.click(
				screen.getByRole("button", { name: "Load full trace details" }),
			);
			await waitFor(() =>
				expect(mockedGetTraceDetail).toHaveBeenCalledWith(VALID_ID, {
					project_id: PROJECT_ID,
					cursor: undefined,
					signal: expect.any(AbortSignal),
				}),
			);
			fireEvent.click(screen.getByRole("tab", { name: "Events" }));
			await waitFor(() =>
				expect(screen.getByTestId("detail-events")).toHaveTextContent(
					"full-retained-event",
				),
			);
			expect(
				screen.getByRole("button", { name: "Load remaining observations" }),
			).toBeInTheDocument();
		});
	}

	it("keeps a newer compact live row reloadable when an earlier REST fallback settles", async () => {
		selectedProjectId = PROJECT_ID;
		let resolvePage!: (
			page: Awaited<ReturnType<typeof getTraceDetail>>,
		) => void;
		mockedGetTraceDetail.mockReturnValueOnce(
			new Promise((resolve) => {
				resolvePage = resolve;
			}),
		);
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		await act(async () =>
			callbacks.onSnapshot({
				observations: [makeObservation()],
				detail_omitted: true,
			}),
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Load full trace details" }),
		);
		const newer = makeObservation({
			observation_id: "3".repeat(16),
			name: "newer live row",
		});
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID } as TraceRow,
			observations: [newer as unknown as ObservationRow],
		});
		await act(async () => {
			callbacks.onObservation({
				observation: newer,
				detail_omitted: true,
			});
			resolvePage({
				trace: { trace_id: VALID_ID } as TraceRow,
				observations: [makeObservation() as unknown as ObservationRow],
			});
		});
		await waitFor(() =>
			expect(screen.getByTestId("span-tree")).toHaveTextContent(
				"newer live row",
			),
		);
		expect(
			screen.getByRole("button", { name: "Load full trace details" }),
		).toBeEnabled();
	});

	it("replaces absent rows and pending work on a complete reconnect snapshot", async () => {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		const removed = makeObservation({
			observation_id: "b".repeat(16),
			status: "error",
		});
		vi.useFakeTimers();
		act(() =>
			callbacks.onSnapshot({
				observations: [removed],
				snapshot_truncated: true,
				next_cursor: "old",
			}),
		);
		act(() => {
			callbacks.onObservation({ observation: removed });
			callbacks.onSnapshot({ observations: [makeObservation()] });
		});
		await act(() => vi.advanceTimersByTimeAsync(1000));
		expect(screen.getAllByTestId("span-row")).toHaveLength(1);
		expect(screen.getByTestId("trace-summary")).not.toHaveTextContent(
			"error in loaded",
		);
		expect(screen.queryByText("Load remaining observations")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(mockedGetTraceDetail).not.toHaveBeenCalled();
	});

	it("flags more than seven retained IDs on reconnect and restarts at the fresh cursor", async () => {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		const trace = { trace_id: VALID_ID, project_id: PROJECT_ID } as TraceRow;
		const rows = Array.from({ length: 9 }, (_, i) =>
			makeObservation({ observation_id: (i + 1).toString().repeat(16) }),
		);
		const snapshot = {
			observations: rows.slice(0, 1),
			snapshot_truncated: true,
			next_cursor: "first",
		};
		vi.useFakeTimers();
		act(() =>
			callbacks.onSnapshot({ ...snapshot, observations: rows.slice(0, 7) }),
		);
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace,
			observations: rows.slice(7) as unknown as ObservationRow[],
			next_cursor: "old",
		});
		await act(async () => {
			fireEvent.click(screen.getByText("Load remaining observations"));
		});
		expect(screen.getAllByTestId("span-row")).toHaveLength(9);
		act(() => callbacks.onSnapshot(snapshot));
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(screen.getByRole("alert")).toHaveTextContent(
			"reload from the first page",
		);
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByTestId("refresh-trace"));
		expect(screen.queryByTestId("span-row")).toBeNull();
		expect(screen.queryByText("Load remaining observations")).toBeNull();
		act(() => callbacks.onSnapshot({ ...snapshot, next_cursor: "new" }));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getAllByTestId("span-row")).toHaveLength(1);
		mockedGetTraceDetail.mockResolvedValueOnce({ trace, observations: [] });
		await act(async () => {
			fireEvent.click(screen.getByText("Load remaining observations"));
		});
		expect(mockedGetTraceDetail).toHaveBeenLastCalledWith(VALID_ID, {
			project_id: PROJECT_ID,
			cursor: "new",
			signal: expect.any(AbortSignal),
		});
	});

	it("keeps a visible recovery path when the seven-ID reconnect check misses a retained row", async () => {
		selectedProjectId = PROJECT_ID;
		renderAt(VALID_ID);
		const callbacks = handleByTraceId.get(VALID_ID)!.callbacks!;
		const ids = Array.from({ length: 7 }, (_, i) =>
			(i + 1).toString().repeat(16),
		);
		const observations = ids.map((observation_id) =>
			makeObservation({ observation_id }),
		);
		vi.useFakeTimers();
		act(() => callbacks.onSnapshot({ observations }));
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID } as TraceRow,
			observations: observations.slice(1) as unknown as ObservationRow[],
		});
		act(() =>
			callbacks.onSnapshot({
				observations: [makeObservation({ observation_id: "a".repeat(16) })],
				snapshot_truncated: true,
				next_cursor: "fresh",
			}),
		);
		expect(screen.getByText(/may be stale until/)).toBeVisible();
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(mockedGetTraceDetail).toHaveBeenCalledTimes(1);
		expect(mockedGetTraceDetail).toHaveBeenCalledWith(VALID_ID, {
			project_id: PROJECT_ID,
			observation_ids: ids,
			signal: expect.any(AbortSignal),
		});
		expect(screen.getByRole("alert")).toHaveTextContent(
			"reload from the first page",
		);
	});

	it("merges a reconnect snapshot with loaded continuations and live rows while refreshing its cursor", async () => {
		selectedProjectId = PROJECT_ID;
		const continuation = makeObservation({
			observation_id: "b".repeat(16),
			name: "continuation",
		});
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID, name: "trace" } as TraceRow,
			observations: [continuation as unknown as ObservationRow],
			next_cursor: "after-continuation",
		});
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({ observation_id: "a".repeat(32), name: "snapshot" }),
				],
				snapshot_truncated: true,
				next_cursor: "first-snapshot-cursor",
			});
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Load remaining observations" }),
		);
		await screen.findByText("continuation");
		const live = makeObservation({
			observation_id: "c".repeat(16),
			name: "live",
		});
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID } as TraceRow,
			observations: [
				{
					...continuation,
					name: "updated continuation",
				} as unknown as ObservationRow,
				live as unknown as ObservationRow,
			],
		});
		await act(async () => {
			handle.callbacks!.onObservation({
				observation: live,
			});
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({ observation_id: "a".repeat(32), name: "snapshot" }),
					makeObservation({
						observation_id: "d".repeat(32),
						name: "reconnect",
					}),
				],
				snapshot_truncated: true,
				next_cursor: "stale-snapshot-cursor",
			});
		});

		await waitFor(() =>
			expect(screen.getAllByTestId("span-row")).toHaveLength(4),
		);
		expect(
			mockedGetTraceDetail.mock.calls[1]?.[1].observation_ids?.sort(),
		).toEqual([continuation.observation_id, live.observation_id]);
		expect(screen.getByTestId("span-tree")).toHaveTextContent(
			"updated continuation",
		);
		expect(screen.getByTestId("span-tree")).toHaveTextContent("live");
		expect(screen.getByTestId("span-tree")).toHaveTextContent("reconnect");
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID, name: "trace" } as TraceRow,
			observations: [],
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Load remaining observations" }),
		);
		await waitFor(() =>
			expect(mockedGetTraceDetail).toHaveBeenLastCalledWith(VALID_ID, {
				project_id: PROJECT_ID,
				cursor: "stale-snapshot-cursor",
				signal: expect.any(AbortSignal),
			}),
		);
	});

	it("updates a fully loaded trace to a truncated reconnect snapshot without losing prior rows", async () => {
		selectedProjectId = PROJECT_ID;
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID, name: "trace" } as TraceRow,
			observations: [
				makeObservation({
					observation_id: "b".repeat(32),
					name: "loaded continuation",
				}) as unknown as ObservationRow,
			],
		});
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({
						observation_id: "a".repeat(32),
						name: "first page",
					}),
				],
				snapshot_truncated: true,
				next_cursor: "initial-cursor",
			});
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Load remaining observations" }),
		);
		await screen.findByText("loaded continuation");
		expect(
			screen.queryByRole("button", { name: "Load remaining observations" }),
		).not.toBeInTheDocument();

		await act(async () => {
			handle.callbacks!.onStatus("complete");
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({
						observation_id: "a".repeat(32),
						name: "first page",
					}),
					makeObservation({
						observation_id: "c".repeat(32),
						name: "new reconnect row",
					}),
				],
				snapshot_truncated: true,
				next_cursor: "reconnect-cursor",
			});
		});

		expect(screen.getByTestId("span-tree")).toHaveTextContent(
			"loaded continuation",
		);
		expect(screen.getByTestId("span-tree")).toHaveTextContent(
			"new reconnect row",
		);
		mockedGetTraceDetail.mockResolvedValueOnce({
			trace: { trace_id: VALID_ID, name: "trace" } as TraceRow,
			observations: [],
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Load remaining observations" }),
		);
		await waitFor(() =>
			expect(mockedGetTraceDetail).toHaveBeenLastCalledWith(VALID_ID, {
				project_id: PROJECT_ID,
				cursor: "reconnect-cursor",
				signal: expect.any(AbortSignal),
			}),
		);
	});

	it("renders the 3 snapshot observation rows in the tree", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({
						observation_id: "a".repeat(32),
						name: "root-span",
					}),
					makeObservation({
						observation_id: "b".repeat(32),
						parent_observation_id: "a".repeat(32),
						name: "child-1",
					}),
					makeObservation({
						observation_id: "c".repeat(32),
						parent_observation_id: "a".repeat(32),
						name: "child-2",
					}),
				],
			});
		});

		const rows = await screen.findAllByTestId("span-row");
		expect(rows).toHaveLength(3);
		expect(screen.getByTestId("trace-header")).toBeInTheDocument();
		expect(screen.getByTestId("trace-workspace")).toBeInTheDocument();
		expect(screen.getByTestId("sse-debug-overlay")).toBeInTheDocument();
		const tree = screen.getByTestId("span-tree");
		expect(tree).toHaveTextContent("root-span");
		expect(tree).toHaveTextContent("child-1");
		expect(tree).toHaveTextContent("child-2");
	});

	it("appends a new observation via onObservation and applies the 1.5s highlight class", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({ observation_id: "a".repeat(32), name: "first" }),
				],
			});
		});
		const tree = screen.getByTestId("span-tree");
		expect(tree).toHaveTextContent("first");

		// New observation arrives via the SSE.
		await act(async () => {
			handle.callbacks!.onObservation({
				observation: makeObservation({
					observation_id: "d".repeat(32),
					name: "new-span",
				}),
			});
		});

		const rows = await screen.findAllByTestId("span-row");
		expect(rows).toHaveLength(2);

		// The new row carries the `bg-accent/40` highlight class — same as the
		// 1.5s pattern used on the list pages.
		const newRow = rows.find(
			(r) => r.getAttribute("data-observation-id") === "d".repeat(32),
		);
		expect(newRow).toBeDefined();
		expect(newRow!.className).toContain("bg-accent/40");
	});

	it("keeps a repeated live observation highlighted until its latest version expires", async () => {
		selectedProjectId = PROJECT_ID;
		for (const name of ["first update", "second update"]) {
			mockedGetTraceDetail.mockResolvedValueOnce({
				trace: { trace_id: VALID_ID, project_id: PROJECT_ID } as TraceRow,
				observations: [makeObservation({ name }) as unknown as ObservationRow],
			});
		}
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;
		vi.useFakeTimers();

		await act(async () => {
			handle.callbacks!.onSnapshot({ observations: [makeObservation()] });
			handle.callbacks!.onObservation({
				observation: makeObservation({ name: "first update" }),
			});
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_000);
		});
		await act(async () => {
			handle.callbacks!.onObservation({
				observation: makeObservation({ name: "second update" }),
			});
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});

		const row = screen.getByTestId("span-row");
		expect(row).toHaveAttribute("data-highlighted", "true");
		expect(row).toHaveTextContent("second update");

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_000);
		});
		expect(row).toHaveAttribute("data-highlighted", "false");
	});

	it("shows malformed-data diagnostics rather than silently dropping it", async () => {
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [makeObservation(), { name: "missing id" }],
			});
		});

		expect(screen.getByTestId("trace-diagnostics")).toHaveTextContent(
			"1 malformed observation was ignored",
		);
	});
});

describe("TraceDetailPage — Stream toggle", () => {
	it("preserves a complete stream status as Recorded", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;
		await act(async () => {
			handle.callbacks!.onSnapshot({ observations: [makeObservation()] });
			handle.callbacks!.onStatus("complete");
		});

		expect(screen.getByTestId("trace-recording-status")).toHaveTextContent(
			"Recorded",
		);
	});

	it("starts On/Streaming on a connected snapshot", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({ observation_id: "a".repeat(32), name: "live" }),
				],
			});
		});

		const toggle = await screen.findByTestId("stream-toggle");
		expect(toggle.getAttribute("data-state")).toBe("on-open");
		expect(
			screen.getByTestId("stream-toggle-button").getAttribute("aria-checked"),
		).toBe("true");
		expect(screen.getByTestId("stream-toggle-button").textContent).toMatch(
			/Streaming/,
		);
	});

	it("clicking the toggle flips it to Off/Paused, clicking again restores it", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({
						observation_id: "a".repeat(32),
						name: "before-pause",
					}),
				],
			});
		});

		const button = await screen.findByTestId("stream-toggle-button");

		fireEvent.click(button);
		await waitFor(() =>
			expect(
				screen.getByTestId("stream-toggle").getAttribute("data-state"),
			).toBe("off"),
		);
		expect(button.textContent).toMatch(/Paused/);

		fireEvent.click(button);
		await waitFor(() =>
			expect(
				screen.getByTestId("stream-toggle").getAttribute("data-state"),
			).toBe("on-open"),
		);
		expect(button.textContent).toMatch(/Streaming/);
	});
});

describe("TraceDetailPage — span detail tabs", () => {
	it("clicking a span row renders its input/output/metadata in the detail panel", async () => {
		renderAt(VALID_ID);

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({
				observations: [
					makeObservation({
						observation_id: "a".repeat(32),
						name: "click-me",
						input_text: "INPUT_TEXT_HERE",
						output_text: "OUTPUT_TEXT_HERE",
						metadata: JSON.stringify({
							schema_version: 1,
							attributes: [
								{ key: "tool", value: { stringValue: "x" } },
								{ key: "value", value: { intValue: 42 } },
							],
							prompt_provenance: null,
						}),
					}),
				],
			});
		});

		const row = await screen.findByTestId("span-row");
		fireEvent.click(row);

		// The detail panel reads from the selected workspace observation.
		const detail = await screen.findByTestId("observation-detail");
		expect(detail).toBeInTheDocument();
		fireEvent.click(screen.getByRole("tab", { name: /Input/i }));
		expect(screen.getByTestId("detail-input")).toHaveTextContent(
			/INPUT_TEXT_HERE/,
		);

		// Switch to the Output tab and check the rendered text.
		fireEvent.click(screen.getByRole("tab", { name: /Output/i }));
		expect(screen.getByTestId("detail-output")).toHaveTextContent(
			/OUTPUT_TEXT_HERE/,
		);

		// The metadata tree opens fully expanded in the detail panel.
		fireEvent.click(screen.getByRole("tab", { name: /Metadata/i }));
		const metadataTree = screen.getByTestId("detail-metadata");
		expect(within(metadataTree).getByText('"x"')).toBeInTheDocument();
		expect(
			within(metadataTree).getByRole("button", {
				name: "Collapse all JSON nodes",
			}),
		).toBeInTheDocument();
	});

	it("identifies retained-field truncation without presenting excerpts as full values", async () => {
		render(
			<ObservationDetailPanel
				traceId={VALID_ID}
				observation={{
					...makeObservation({
						input_text: "retained input",
						output_text: "retained output",
						input_retained_truncated: true,
						output_retained_truncated: true,
						metadata: JSON.stringify({
							schema_version: 1,
							attributes: [],
							prompt_provenance: null,
							truncated: true,
						}),
					}),
					observation_id: "obs-retained",
				}}
			/>,
		);

		const truncationState = screen.getByRole("status");
		expect(truncationState).toHaveTextContent("Input retained at 8 KiB");
		expect(truncationState).toHaveTextContent("Output retained at 8 KiB");
		expect(truncationState).toHaveTextContent("Metadata retained at 16 KiB");
	});

	it("persists the keyboard-accessible split and moves the closed inspector trigger into a distinct rail", async () => {
		window.localStorage.setItem(
			"glasshouse.trace-detail.workspace-width",
			"44",
		);
		renderAt(VALID_ID);
		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		await act(async () => {
			handle.callbacks!.onSnapshot({ observations: [makeObservation()] });
		});

		const splitter = screen.getByTestId("trace-detail-splitter");
		expect(splitter).toHaveAttribute("role", "separator");
		expect(splitter).toHaveAttribute("aria-valuenow", "44");
		fireEvent.keyDown(splitter, { key: "ArrowRight" });
		expect(splitter).toHaveAttribute("aria-valuenow", "46");
		expect(
			window.localStorage.getItem("glasshouse.trace-detail.workspace-width"),
		).toBe("46");

		fireEvent.keyDown(screen.getByTestId("observation-detail"), {
			key: "Escape",
		});
		expect(screen.queryByTestId("observation-detail")).not.toBeInTheDocument();
		const inspectorRail = screen.getByRole("complementary", {
			name: "Inspector",
		});
		expect(inspectorRail).toHaveClass("xl:border-l", "xl:bg-muted/20");
		expect(screen.getByTestId("show-inspector")).toBeInTheDocument();
		await waitFor(() =>
			expect(document.activeElement).toHaveAttribute(
				"data-observation-id",
				"obs-1",
			),
		);

		fireEvent.click(screen.getByTestId("show-inspector"));
		expect(screen.getByTestId("observation-detail")).toBeInTheDocument();
		expect(
			screen.queryByRole("complementary", { name: "Inspector" }),
		).not.toBeInTheDocument();
	});
});

describe("TraceDetailPage — not_found synthetic status", () => {
	it("keeps independently authorized scores when the original telemetry is no longer available", async () => {
		selectedProjectId = PROJECT_ID;
		vi.mocked(listTraceScores).mockResolvedValue({
			items: [
				{
					project_id: PROJECT_ID,
					id: "historical",
					writer_id: "writer",
					source: "api",
					evaluator: { name: "support", version: "v1" },
					created_at: "2026-01-01T00:00:00Z",
					target: {
						type: "observation",
						trace_id: VALID_ID,
						observation_id: "aaaaaaaaaaaaaaaa",
					},
					name: "resolution",
					value: { type: "categorical", value: "needs_review" },
				},
			],
			next_cursor: null,
		});
		renderAt(VALID_ID);
		expect(screen.queryByText("needs_review")).toBeNull();
		expect(listTraceScores).not.toHaveBeenCalled();

		await waitFor(() => expect(handleByTraceId.has(VALID_ID)).toBe(true));
		const handle = handleByTraceId.get(VALID_ID)!;

		// Server 404 short-circuit fires.
		await act(async () => {
			handle.callbacks!.onStatus("not_found");
		});

		await waitFor(() => {
			expect(screen.getByTestId("trace-not-found")).toBeInTheDocument();
		});
		const panel = openScores();
		expect(await panel.findByText("needs_review")).toBeVisible();
		expect(panel.getByText(/Observation unavailable/)).toBeVisible();
		expect(panel.queryByRole("button", { name: /Open span/ })).toBeNull();
		expect(screen.queryByTestId("trace-header")).toBeNull();
	});
});
