import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	render,
	screen,
	waitFor,
	act,
	fireEvent,
	cleanup,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { TracesTab } from "../../src/routes/observability";
import type { TraceEvent } from "../../src/routes/observability";
import { listTraces } from "../../src/lib/api";
import { noReports, reports } from "../fixtures/usage";

vi.mocked(listTraces);

// --- Mocks -----------------------------------------------------------------
//
// We mock `@tanstack/react-router`, the API client, and `useEventSource`
// directly. The component under test (`TracesTab`) only uses `useNavigate`
// from the router package, so we don't need a full router instance.

const navigate = vi.fn();
let pushEvent: ((msg: { event: string; data: unknown }) => void) | null = null;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
let selectedProjectId: string | null = PROJECT_ID;
let sseUrl = "";

vi.mock("../../src/components/ProjectProvider", () => ({
	useProjectSelection: () => ({ selectedProjectId }),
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
	// Default `listTraces` returns a single row matching the default TRACE_ID
	// so SSE pushes with `TRACE_ID` hit the "in-view" path (highlight + render).
	// Tests that push events with a different id can `mockResolvedValueOnce`
	// to override. Tests that exercise the out-of-view path use the default
	// empty list (mock the response to return `[]`).
	return {
		...actual,
		listTraces: vi.fn(async () => ({
			items: [
				{
					trace_id: TRACE_ID,
					project_id: PROJECT_ID,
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
			],
			total: 1,
		})),
	};
});

vi.mock("../../src/hooks/useEventSource", async () => {
	const actual = await vi.importActual<
		typeof import("../../src/hooks/useEventSource")
	>("../../src/hooks/useEventSource");
	let forcedStatus: "open" | "closed" | null = null;
	const setSseStatus = (next: "open" | "closed" | null) => {
		forcedStatus = next;
	};
	// Expose the mutators via the test scope.
	Object.assign(globalThis as Record<string, unknown>, {
		__setSseStatus: setSseStatus,
	});

	let _lastCallUrl = "";
	return {
		...actual,
		useEventSource: (
			url: string,
			opts: {
				enabled?: boolean;
				onMessage?: (msg: { event: string; data: unknown }) => void;
			} = {},
		) => {
			const [paused, setPaused] = React.useState(false);
			pushEvent = opts.onMessage ?? null;
			sseUrl = url;
			_lastCallUrl = url;
			return {
				get status(): "connecting" | "open" | "closed" {
					if (forcedStatus) return forcedStatus;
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
				reconnect: (next?: { pause?: boolean }) =>
					setPaused(next?.pause === true),
			};
		},
		__getSseUrl: () => _lastCallUrl,
	};
});

// --- Helpers ---------------------------------------------------------------

const TRACE_ID = "0123456789abcdef0123456789abcdef";

function makeTraceEvent(
	overrides: Partial<
		Pick<
			TraceEvent,
			"trace_id" | "name" | "status" | "start_time" | "end_time" | "duration_ms"
		>
	> = {},
): TraceEvent {
	return {
		trace_id: overrides.trace_id ?? TRACE_ID,
		project_id: PROJECT_ID,
		name: overrides.name ?? "llm.call",
		start_time: overrides.start_time ?? "2026-01-01 00:00:00",
		end_time: overrides.end_time ?? "2026-01-01 00:00:01",
		duration_ms: overrides.duration_ms ?? 1000,
		status: overrides.status ?? "ok",
		user_id: "u1",
		session_id: "s1",
		agent_id: "agent-1",
		agent_version: "v1",
		env: "dev",
		tags: [],
		input_text: "hello",
		output_text: "world",
		scores_summary: "",
	};
}

function renderWithQueryClient(ui: React.ReactNode) {
	const qc = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, staleTime: 0 },
		},
	});
	return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
	navigate.mockReset();
	navigate.mockResolvedValue(undefined);
	pushEvent = null;
	selectedProjectId = PROJECT_ID;
	sseUrl = "";
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

// --- Tests -----------------------------------------------------------------

describe("Session usage", () => {
	const read = vi.fn<typeof fetch>();
	const label = "Run+Aa:b/c-1";
	const from = "2026-01-01T00:00:00.123Z";
	const to = "2026-01-08T00:00:00.123Z";
	const result = {
		...reports,
		scope: "retained_session_window",
		attribution_policy_version: 1,
	};
	const empty = {
		...noReports,
		scope: result.scope,
		attribution_policy_version: 1,
		status: "no_measurement",
	};
	const button = (name: string) => screen.getByRole("button", { name });
	const change = (name: string, value: string) =>
		fireEvent.change(screen.getByLabelText(name), { target: { value } });
	function fill() {
		fireEvent.click(button("Session usage"));
		change("Exact session ID", label);
		change("From (UTC)", from);
		change("To (UTC)", to);
	}
	beforeEach(() => {
		read.mockReset();
		vi.stubGlobal("fetch", read);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reads only on explicit submission; sends four exact selectors including literal plus and inclusive seven-day bounds", async () => {
		const pending = Promise.withResolvers<Response>();
		read.mockReturnValueOnce(pending.promise);
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call");
		const lists = vi.mocked(listTraces).mock.calls.length;
		fill();
		expect(read).not.toHaveBeenCalled();
		fireEvent.click(button("Read usage"));
		expect(screen.getByText(/Loading session usage/)).toBeVisible();
		expect(read).toHaveBeenCalledExactlyOnceWith(
			`/v1/session-usage?project_id=${PROJECT_ID}&filter%5Bsession_id%5D=Run%2BAa%3Ab%2Fc-1&filter%5Btime.from%5D=2026-01-01T00%3A00%3A00.123Z&filter%5Btime.to%5D=2026-01-08T00%3A00%3A00.123Z`,
			expect.objectContaining({
				signal: expect.any(AbortSignal),
				credentials: "same-origin",
			}),
		);
		await act(async () => pending.resolve(Response.json(result)));
		expect(screen.getByText("18014398509481981")).toBeVisible();
		expect(screen.getByText(/not complete upstream usage/i)).toBeVisible();
		expect(listTraces).toHaveBeenCalledTimes(lists);
		expect(navigate).not.toHaveBeenCalled();
		expect(window.location.href).not.toContain("Run");
		change("To (UTC)", from);
		expect(screen.queryByText("18014398509481981")).toBeNull();
		read.mockResolvedValueOnce(Response.json(empty));
		fireEvent.click(button("Read usage"));
		expect(await screen.findByText(/No measurement/)).toBeVisible();
	});

	it("does not guess a missing Project or time window, normalize a label, or accept invalid calendar bounds", () => {
		selectedProjectId = null;
		const page = renderWithQueryClient(<TracesTab />);
		expect(button("Session usage")).toBeDisabled();
		page.unmount();
		selectedProjectId = PROJECT_ID;
		renderWithQueryClient(<TracesTab />);
		fireEvent.click(button("Session usage"));
		expect(screen.getByLabelText("From (UTC)")).toHaveValue("");
		expect(screen.getByLabelText("To (UTC)")).toHaveValue("");
		change("From (UTC)", from);
		change("Exact session ID", label);
		expect(button("Read usage")).toBeDisabled();
		for (const value of [
			"2026-01-08T00:00:00.124Z",
			"2026-01-01T00:00:00Z",
			"2026-02-30T00:00:00Z",
			"2026-01-02T00:00:00.0001Z",
			"2026-01-02T00:00:00+01:00",
		]) {
			change("To (UTC)", value);
			expect(button("Read usage")).toBeDisabled();
		}
		change("To (UTC)", to);
		for (const value of [
			"",
			` ${label}`,
			`${label} `,
			"a".repeat(129),
			"a&b",
		]) {
			change("Exact session ID", value);
			expect(button("Read usage")).toBeDisabled();
		}
		expect(read).not.toHaveBeenCalled();
	});

	it.each(["Project", "Exact session ID", "From (UTC)", "To (UTC)"])(
		"discards a delayed response after changing %s",
		async (field) => {
			const pending = Promise.withResolvers<Response>();
			read.mockReturnValueOnce(pending.promise);
			const client = new QueryClient();
			const tab = () => (
				<QueryClientProvider client={client}>
					<TracesTab />
				</QueryClientProvider>
			);
			const page = render(tab());
			fill();
			fireEvent.click(button("Read usage"));
			if (field === "Project") {
				selectedProjectId = OTHER_PROJECT_ID;
				page.rerender(tab());
			} else {
				change(field, "");
				change(
					field,
					field === "From (UTC)" ? from : field === "To (UTC)" ? to : label,
				);
			}
			expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
			await act(async () => pending.resolve(Response.json(result)));
			expect(screen.queryByText("18014398509481981")).toBeNull();
			expect(read).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		[413, /budget.*narrow/i],
		[503, /temporarily unavailable/i],
		[504, /deadline/i],
		[500, /could not load session usage/i],
	] as const)(
		"distinguishes HTTP %i and retries without disclosing diagnostics",
		async (status, message) => {
			read
				.mockResolvedValueOnce(
					Response.json({ code: "ERROR", message: "private" }, { status }),
				)
				.mockResolvedValueOnce(Response.json(result));
			renderWithQueryClient(<TracesTab />);
			fill();
			fireEvent.click(button("Read usage"));
			expect(await screen.findByRole("alert")).toHaveTextContent(message);
			expect(screen.queryByText(/private|No measurement/)).toBeNull();
			fireEvent.click(button("Retry usage"));
			expect(await screen.findByText("18014398509481981")).toBeVisible();
		},
	);
});

describe("TracesTab — SSE merge + highlight", () => {
	it("renders filters in a responsive labeled filter bar", async () => {
		renderWithQueryClient(<TracesTab />);
		expect(
			await screen.findByRole("group", { name: "Filters" }),
		).toBeInTheDocument();
		expect(screen.getByLabelText("Name")).toBeInTheDocument();
	});

	it("highlights an in-view SSE event row", async () => {
		renderWithQueryClient(<TracesTab />);

		await screen.findByText("first.call", {}, { timeout: 2000 });

		await waitFor(() => expect(pushEvent).not.toBeNull());

		// Wire format: `data: JSON.stringify({ trace: <TraceRow> })`.

		act(() => {
			pushEvent!({
				event: "trace",
				data: { trace: makeTraceEvent({ name: "first.call" }) },
			});
		});

		const cell = await screen.findByText("first.call");
		const row = cell.closest("tr");
		expect(row).not.toBeNull();
		expect(row!.getAttribute("data-highlighted")).toBe("true");
		expect(vi.mocked(listTraces)).toHaveBeenCalledWith(
			expect.objectContaining({ project_id: PROJECT_ID }),
		);
		expect(sseUrl).toBe(`/v1/traces/events?project_id=${PROJECT_ID}`);
	});

	it("does not double-count when the same SSE event arrives twice (highlight Set dedup)", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());

		// Push the same in-view event twice → Set-based highlight dedup keeps
		// `highlightedKeys` a single entry per id, and the rendered row appears
		// exactly once (paginated is untouched by SSE).
		act(() => {
			pushEvent!({
				event: "trace",
				data: { trace: makeTraceEvent({ name: "first.call" }) },
			});
		});
		act(() => {
			pushEvent!({
				event: "trace",
				data: { trace: makeTraceEvent({ name: "first.call" }) },
			});
		});

		const cell = await screen.findByText("first.call");
		const row = cell.closest("tr");
		expect(row).not.toBeNull();
		expect(row!.getAttribute("data-highlighted")).toBe("true");
	});

	it("navigates to /observability/traces/{32-hex} with NO query string on row click", async () => {
		renderWithQueryClient(<TracesTab />);
		// The mock returns a single row with trace_id = TRACE_ID and name = "first.call".
		// Wait for it to render (proves paginatedIds is populated).
		const cell = await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());

		// Drive an SSE event for the same trace_id → highlights the row in place.
		act(() => {
			pushEvent!({
				event: "trace",
				data: { trace: makeTraceEvent({ name: "clickable" }) },
			});
		});
		const row = cell.closest("tr");
		expect(row).not.toBeNull();
		fireEvent.click(row!);
		fireEvent.keyDown(row!, { key: "Enter" });

		await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
		expect(row).toHaveAttribute("tabindex", "0");
		expect(row).toHaveAttribute("aria-label", `Open trace ${TRACE_ID}`);
		const call = navigate.mock.calls[0]?.[0] as {
			to: string;
			search?: unknown;
		};
		expect(call.to).toBe(`/observability/traces/${TRACE_ID}`);
		expect(call.search).toBeUndefined();
	});

	it("inserts an out-of-view SSE row sorted by start_time DESC and bumps the total", async () => {
		renderWithQueryClient(<TracesTab />);
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(pushEvent).not.toBeNull());
		const list = vi.mocked(listTraces);
		const initial = (await list.mock.results.at(-1)!.value).items[0]!;
		list.mockResolvedValueOnce({
			items: [
				{
					...initial,
					trace_id: "c".repeat(32),
					name: "newer-sse-call",
					start_time: "2026-01-02 00:00:00",
				},
				initial,
			],
			total: 2,
		});

		act(() => {
			pushEvent!({
				event: "trace",
				data: {
					trace: makeTraceEvent({
						trace_id: "c".repeat(32),
						name: "newer-sse-call",
						start_time: "2026-01-02 00:00:00",
					}),
				},
			});
		});

		await screen.findByText("newer-sse-call");
		const newerRow = screen.getByText("newer-sse-call").closest("tr");
		const olderRow = screen.getByText("first.call").closest("tr");
		expect(newerRow).not.toBeNull();
		expect(olderRow).not.toBeNull();
		const tbody = newerRow!.parentElement;
		expect(tbody).not.toBeNull();
		const children = Array.from(tbody!.children);
		const newerIdx = children.indexOf(newerRow!);
		const olderIdx = children.indexOf(olderRow!);
		expect(newerIdx).toBeGreaterThanOrEqual(0);
		expect(olderIdx).toBeGreaterThan(newerIdx);

		expect(screen.getAllByText("newer-sse-call").length).toBe(1);

		await screen.findByText("2 of 2 traces");
	});

	it("renders the Stream toggle on the TracesTab header (SSE open, not paused)", async () => {
		renderWithQueryClient(<TracesTab />);
		const toggle = await screen.findByTestId("stream-toggle");
		expect(toggle.getAttribute("data-state")).toBe("on-open");

		const button = screen.getByTestId("stream-toggle-button");
		expect(button.getAttribute("aria-checked")).toBe("true");
		expect(button.textContent).toMatch(/Streaming/);
	});

	it("renders the Stream toggle as Reconnecting when the SSE status is closed (mock) and not paused", async () => {
		const setStatus = (globalThis as { __setSseStatus?: (s: "closed") => void })
			.__setSseStatus;
		setStatus?.("closed");
		try {
			renderWithQueryClient(<TracesTab />);
			const toggle = await screen.findByTestId("stream-toggle");
			expect(toggle.getAttribute("data-state")).toBe("on-reconnecting");
			expect(screen.getByTestId("stream-toggle-button").textContent).toMatch(
				/Reconnecting/,
			);
		} finally {
			setStatus?.(null as unknown as "closed");
		}
	});

	it("Stream toggle flips state to off and resumes after a second click", async () => {
		renderWithQueryClient(<TracesTab />);
		const button = await screen.findByTestId("stream-toggle-button");

		// Open → click → off (Paused).
		fireEvent.click(button);
		await waitFor(() =>
			expect(
				screen.getByTestId("stream-toggle").getAttribute("data-state"),
			).toBe("off"),
		);
		expect(button.getAttribute("aria-checked")).toBe("false");
		expect(button.textContent).toMatch(/Paused/);

		// Click again → on (Streaming).
		fireEvent.click(button);
		await waitFor(() =>
			expect(
				screen.getByTestId("stream-toggle").getAttribute("data-state"),
			).toBe("on-open"),
		);
		expect(button.getAttribute("aria-checked")).toBe("true");
		expect(button.textContent).toMatch(/Streaming/);
	});

	it("re-runs the listTraces query when a filter input changes (filters flow to the API)", async () => {
		// Regression: prior to wiring `onFiltersChange`, typing in the FilterableTable
		// inputs updated only its local state — the host hook's `filters` state never
		// changed, the queryKey stayed frozen, and no API call was made. This test
		// types into the Name filter and asserts listTraces is called again with the
		// new `name` param after the 250ms debounce.
		const fn = vi.mocked(listTraces);
		fn.mockClear();

		renderWithQueryClient(<TracesTab />);

		// First page fetch is unconditional on mount.
		await screen.findByText("first.call", {}, { timeout: 2000 });
		await waitFor(() => expect(fn.mock.calls.length).toBeGreaterThanOrEqual(1));
		const initialCalls = fn.mock.calls.length;

		// Type into the Name filter — the input whose placeholder is the
		// TRACE_FILTER_FIELDS `name` placeholder ("e.g. llm.call or tool.search_db").
		const nameInput = screen.getByPlaceholderText(
			"e.g. llm.call or tool.search_db",
		);
		nameInput.focus();
		fireEvent.change(nameInput, { target: { value: "specific-name" } });

		// FilterableTable debounces by 250ms; advance past it.
		await act(async () => {
			await new Promise((r) => setTimeout(r, 300));
		});

		await waitFor(() =>
			expect(fn.mock.calls.length).toBeGreaterThan(initialCalls),
		);

		// The most recent call carries the new filter value.
		const lastCall = fn.mock.calls[fn.mock.calls.length - 1]?.[0] as {
			name?: string;
		};
		expect(lastCall?.name).toBe("specific-name");
		expect(screen.getByRole("textbox", { name: "Name" })).toBe(nameInput);
		expect(nameInput).toHaveFocus();
	});

	it("isolates REST rows and SSE scope when the selected project changes", async () => {
		vi.mocked(listTraces).mockImplementation(async (params) => {
			const projectId = params.project_id;
			return {
				items: [
					{
						trace_id: projectId === PROJECT_ID ? TRACE_ID : "f".repeat(32),
						project_id: projectId,
						name:
							projectId === PROJECT_ID ? "project-a-trace" : "project-b-trace",
						start_time: "2026-01-01 00:00:00",
						end_time: null,
						duration_ms: null,
						status: "ok" as const,
						user_id: "",
						session_id: "",
						agent_id: "",
						agent_version: "",
						env: "",
						tags: [],
						input_text: "",
						output_text: "",
						scores_summary: "",
					},
				],
				total: 1,
			};
		});
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
		});
		const rendered = render(
			<QueryClientProvider client={client}>
				<TracesTab />
			</QueryClientProvider>,
		);
		await screen.findByText("project-a-trace");

		selectedProjectId = OTHER_PROJECT_ID;
		rendered.rerender(
			<QueryClientProvider client={client}>
				<TracesTab />
			</QueryClientProvider>,
		);

		await screen.findByText("project-b-trace");
		expect(screen.queryByText("project-a-trace")).not.toBeInTheDocument();
		expect(sseUrl).toBe(`/v1/traces/events?project_id=${OTHER_PROJECT_ID}`);
	});
});
