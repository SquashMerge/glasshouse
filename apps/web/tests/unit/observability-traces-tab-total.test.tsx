// The live list must use the same rows, order and total as scoped REST.

import {
	describe,
	it,
	expect,
	vi,
	beforeAll,
	beforeEach,
	afterEach,
} from "vitest";
import {
	render,
	screen,
	waitFor,
	act,
	cleanup,
	fireEvent,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { TracesTab, type TraceEvent } from "../../src/routes/observability";
import { listTraces, type TraceListResponse } from "../../src/lib/api";

const list = vi.mocked(listTraces);

async function initialRow() {
	return (await list.mock.results.at(-1)!.value).items[0]!;
}

const navigate = vi.fn();
let pushEvent: ((msg: { event: string; data: unknown }) => void) | null = null;

vi.mock("../../src/components/ProjectProvider", () => ({
	useProjectSelection: () => ({ selectedProjectId: "proj-1" }),
}));

vi.mock("@tanstack/react-router", async () => {
	const actual = await vi.importActual<typeof import("@tanstack/react-router")>(
		"@tanstack/react-router",
	);
	return {
		...actual,
		useNavigate: () => navigate,
		useLocation: () => ({ searchStr: "" }),
	};
});

vi.mock("../../src/lib/api", async () => {
	const actual =
		await vi.importActual<typeof import("../../src/lib/api")>(
			"../../src/lib/api",
		);
	return {
		...actual,
		listTraces: vi.fn(async () => ({
			items: [
				{
					trace_id: "t0000000000000000000000000000a",
					project_id: "proj-1",
					name: "first.call",
					start_time: "2026-01-01 00:00:00",
					end_time: "2026-01-01 00:00:01",
					duration_ms: 1000,
					status: "ok" as const,
					user_id: "u1",
					session_id: "s1",
					agent_id: "agent-1",
					agent_version: "v1",
					env: "dev",
					tags: [],
					input_text: "hello",
					output_text: "world",
					scores_summary: "",
				},
			],
			total: 1,
		})),
	};
});

vi.mock("../../src/hooks/useEventSource", async () => {
	const actual = await vi.importActual<
		typeof import("../../src/hooks/useEventSource")
	>("../../src/hooks/useEventSource");
	return {
		...actual,
		useEventSource: (
			_url: string,
			opts: {
				enabled?: boolean;
				onMessage?: (msg: { event: string; data: unknown }) => void;
			} = {},
		) => {
			pushEvent = opts.onMessage ?? null;
			let paused = false;
			return {
				get status(): "connecting" | "open" | "closed" {
					return opts.enabled === false ? "closed" : "open";
				},
				get paused(): boolean {
					return paused;
				},
				get lastEventAt(): number | null {
					return paused ? null : Date.now();
				},
				get debug() {
					return {
						framesReceived: 0,
						bufferDepth: 0,
						reconnectAttempts: 0,
						lastError: null,
					};
				},
				reconnect: (next?: { pause?: boolean }) => {
					if (next?.pause !== undefined) paused = next.pause;
				},
			};
		},
	};
});

function makeTraceEvent(
	overrides: Partial<Pick<TraceEvent, "trace_id" | "name" | "start_time">> = {},
): TraceEvent {
	return {
		trace_id: overrides.trace_id ?? "0".repeat(32),
		project_id: "proj-1",
		name: overrides.name ?? "sse-new",
		start_time: overrides.start_time ?? "2026-01-02 00:00:00",
		end_time: "2026-01-02 00:00:01",
		duration_ms: 1000,
		status: "ok",
		user_id: "u1",
		session_id: "s1",
		agent_id: "agent-1",
		agent_version: "v1",
		env: "dev",
		tags: [],
		input_text: "",
		output_text: "",
		scores_summary: "",
	};
}

beforeAll(() => {
	// @ts-expect-error -- globalThis augmentation for jsdom test env
	globalThis.IntersectionObserver = class {
		observe() {}
		disconnect() {}
		unobserve() {}
	};
});

function renderWithQueryClient(ui: React.ReactNode) {
	const qc = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
	});
	return {
		...render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>),
		queryClient: qc,
	};
}

beforeEach(() => {
	list.mockClear();
	navigate.mockReset();
	pushEvent = null;
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("TracesTab — total counter + visible SSE merge", () => {
	it("bumps counter and inserts out-of-view SSE rows sorted by start_time DESC", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());
		await screen.findByText("1 of 1 trace");

		const row = await initialRow();
		list.mockResolvedValueOnce({
			items: [
				{ ...row, trace_id: "b".repeat(32), name: "newest" },
				{ ...row, trace_id: "a".repeat(32), name: "middle" },
				{ ...row, trace_id: "c".repeat(32), name: "oldest" },
				row,
			],
			total: 4,
		});
		act(() => {
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "a".repeat(32),
						name: "middle",
						start_time: "2026-01-02 12:00:00",
					}),
				},
			});
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "b".repeat(32),
						name: "newest",
						start_time: "2026-01-03 00:00:00",
					}),
				},
			});
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "c".repeat(32),
						name: "oldest",
						start_time: "2026-01-02 06:00:00",
					}),
				},
			});
		});

		await screen.findByText("4 of 4 traces", {}, { timeout: 2000 });
		expect(list).toHaveBeenCalledTimes(2);

		// All 3 SSE rows render in the table.
		expect(screen.queryByText("newest")).toBeInTheDocument();
		expect(screen.queryByText("middle")).toBeInTheDocument();
		expect(screen.queryByText("oldest")).toBeInTheDocument();

		// Sort order: newest > middle > oldest > first.call.
		const tbody = screen.getByText("newest").closest("tr")!.parentElement!;
		const children = Array.from(tbody.children);
		const idx = (name: string) =>
			children.findIndex((row) => row.textContent?.includes(name));
		expect(idx("newest")).toBeLessThan(idx("middle"));
		expect(idx("middle")).toBeLessThan(idx("oldest"));
		expect(idx("oldest")).toBeLessThan(idx("first.call"));
	});

	it("does not bump the counter on an in-view SSE event (highlight only, no row reorder)", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());
		await screen.findByText("1 of 1 trace");

		act(() => {
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "t0000000000000000000000000000a",
						name: "first.call",
						start_time: "2026-01-01 00:00:00",
					}),
				},
			});
		});

		await waitFor(() => {
			expect(screen.queryByText("1 of 2 traces")).not.toBeInTheDocument();
		});
		await screen.findByText("1 of 1 trace");

		const cell = screen.getByText("first.call");
		const row = cell.closest("tr");
		expect(row?.getAttribute("data-highlighted")).toBe("true");
	});

	it("deduplicates repeated SSE frames and lets the canonical payload win", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());

		const id = "d".repeat(32);
		const row = await initialRow();
		list.mockResolvedValueOnce({
			items: [{ ...row, trace_id: id, name: "canonical" }, row],
			total: 2,
		});
		act(() => {
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({ trace_id: id, name: "first payload" }),
				},
			});
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({ trace_id: id, name: "latest payload" }),
				},
			});
		});

		await screen.findByText("2 of 2 traces");
		expect(screen.queryByText("first payload")).not.toBeInTheDocument();
		expect(screen.queryByText("latest payload")).not.toBeInTheDocument();
		expect(screen.getAllByText("canonical")).toHaveLength(1);
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("reconciles the total when REST later includes a streamed row", async () => {
		const { queryClient } = renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());

		const streamed = makeTraceEvent({
			trace_id: "e".repeat(32),
			name: "absorbed",
		});
		const row = await initialRow();
		list.mockResolvedValueOnce({
			items: [
				row,
				{ ...row, trace_id: streamed.trace_id, name: streamed.name },
			],
			total: 2,
		});
		act(() => pushEvent!({ event: "trace", data: { trace: streamed } }));
		await screen.findByText("2 of 2 traces");

		vi.mocked(listTraces).mockResolvedValueOnce({
			items: [
				{
					trace_id: "t0000000000000000000000000000a",
					project_id: "proj-1",
					name: "first.call",
					start_time: "2026-01-01 00:00:00",
					end_time: "2026-01-01 00:00:01",
					duration_ms: 1000,
					status: "ok",
					user_id: "u1",
					session_id: "s1",
					agent_id: "agent-1",
					agent_version: "v1",
					env: "dev",
					tags: [],
					input_text: "hello",
					output_text: "world",
					scores_summary: "",
				},
				{
					...streamed,
					project_id: "proj-1",
					end_time: streamed.end_time ?? null,
					duration_ms: streamed.duration_ms ?? null,
					user_id: streamed.user_id ?? "",
					session_id: streamed.session_id ?? "",
					agent_id: streamed.agent_id ?? "",
					agent_version: streamed.agent_version ?? "",
					env: streamed.env ?? "",
					tags: streamed.tags ?? [],
					input_text: streamed.input_text ?? "",
					output_text: streamed.output_text ?? "",
					scores_summary: streamed.scores_summary ?? "",
				},
			],
			total: 2,
		});
		await act(async () =>
			queryClient.invalidateQueries({ queryKey: ["traces"] }),
		);

		await screen.findByText("2 of 2 traces");
		expect(screen.getAllByText("absorbed")).toHaveLength(1);
	});

	it("uses trace_id DESC as the deterministic tie-breaker", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());
		const row = await initialRow();
		list.mockResolvedValueOnce({
			items: [
				{ ...row, trace_id: "b".repeat(32), name: "tie-b" },
				{ ...row, trace_id: "a".repeat(32), name: "tie-a" },
				row,
			],
			total: 3,
		});

		act(() => {
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "a".repeat(32),
						name: "tie-a",
						start_time: "2026-01-03 00:00:00",
					}),
				},
			});
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "b".repeat(32),
						name: "tie-b",
						start_time: "2026-01-03 00:00:00",
					}),
				},
			});
		});

		const rowB = await screen.findByText("tie-b");
		const tbody = rowB.closest("tr")!.parentElement!;
		const rows = Array.from(tbody.children);
		expect(rows.indexOf(rowB.closest("tr")!)).toBeLessThan(
			rows.indexOf(screen.getByText("tie-a").closest("tr")!),
		);
	});

	it("caps highlights, not canonical rows, and coalesces an event burst", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());
		await screen.findByText("1 of 1 trace");
		const first = await initialRow();
		const rows = Array.from({ length: 31 }, (_, i) => ({
			...first,
			trace_id: `sse${String(i).padStart(29, "0")}`,
			name: `sse-${i}`,
		}));
		list.mockResolvedValueOnce({
			items: [...rows.reverse(), first],
			total: 32,
		});

		act(() => {
			for (let i = 0; i < 31; i++) {
				pushEvent!({
					event: "trace",
					data: {
						trace: makeTraceEvent({
							trace_id: `sse${String(i).padStart(29, "0")}`,
							name: `sse-${i}`,
							start_time: `2026-01-02 ${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00`,
						}),
					},
				});
			}
		});

		await screen.findByText("32 of 32 traces");
		expect(list).toHaveBeenCalledTimes(2);
		expect(screen.getByText("sse-0").closest("tr")).toHaveAttribute(
			"data-highlighted",
			"false",
		);
		expect(screen.getByText("sse-30").closest("tr")).toHaveAttribute(
			"data-highlighted",
			"true",
		);
		expect(screen.queryByText("sse-29")).toBeInTheDocument();
	});

	it("buffers a burst while browsing deep pages and jumps with one fresh first page", async () => {
		const { queryClient } = renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call");
		const first = await initialRow();
		const [query] = queryClient.getQueryCache().getAll();
		act(() => {
			queryClient.setQueryData(query!.queryKey, {
				pages: [0, 1, 2].map((i) => ({
					items: [
						{ ...first, trace_id: String(i).repeat(32), name: `page-${i}` },
					],
					total: 3,
				})),
				pageParams: [undefined, { cursor: "one" }, { cursor: "two" }],
			});
		});
		await screen.findByText("page-2");
		act(() => {
			for (let i = 0; i < 50; i++)
				pushEvent!({ event: "trace", data: { trace: makeTraceEvent() } });
		});
		const jump = await screen.findByRole("button", { name: "Jump to latest" });
		expect(screen.getByText("3 of 3 traces")).toBeInTheDocument();
		expect(list).toHaveBeenCalledTimes(1);
		list.mockResolvedValueOnce({
			items: [{ ...first, name: "latest" }],
			total: 4,
			next_cursor: "fresh",
		});
		fireEvent.click(jump);
		await screen.findByText("latest");
		expect(screen.getByText("1 of 4 traces")).toBeInTheDocument();
		expect(screen.queryByText("page-2")).not.toBeInTheDocument();
		expect(list).toHaveBeenCalledTimes(2);
		expect(list.mock.calls[1]![0].cursor).toBeUndefined();
	});

	it("serializes a trailing refresh and cancels the active scoped request on unmount", async () => {
		const { unmount } = renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call");
		const first = await initialRow();
		let finish!: (page: TraceListResponse) => void;
		list.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const push = () =>
			pushEvent!({ event: "trace", data: { trace: makeTraceEvent() } });
		act(push);
		await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
		act(() => {
			push();
			push();
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 400));
		});
		expect(list).toHaveBeenCalledTimes(2);
		list.mockImplementationOnce(() => new Promise(() => {}));
		finish({ items: [first], total: 1 });
		await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
		const { project_id, signal } = list.mock.calls[2]![0];
		expect(project_id).toBe("proj-1");
		expect(signal?.aborted).toBe(false);
		unmount();
		expect(signal?.aborted).toBe(true);
	});
});
