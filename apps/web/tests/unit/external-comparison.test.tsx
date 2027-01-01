import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthRevalidationContext } from "../../src/components/AuthGate";
import type { Selection } from "../../src/lib/external-comparison";
import { ExternalComparisonPage } from "../../src/routes/external-comparison";
import {
	ComparisonPages,
	firstPage,
} from "../../src/routes/external-comparison-pages";
import { Results } from "../../src/routes/external-comparison-results";
import { AttemptResult } from "../../src/routes/external-trial";

const session = { actor_id: "first", organization_id: "org" };
const project = "11111111-1111-4111-8111-111111111111";
const scope = {
	projects: [{ id: project }],
	selectedProjectId: project,
	isLoading: false,
};
vi.mock("../../src/lib/auth", async (original) => ({
	...(await original<typeof import("../../src/lib/auth")>()),
	getAuthSession: () => session,
}));
vi.mock("../../src/components/ProjectProvider", () => ({
	useProjectSelection: () => scope,
}));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children: ReactNode; to: string }) => (
		<a href={to}>{children}</a>
	),
	useLocation: () => ({ state: {} }),
}));
const fetchMock = vi.fn<typeof fetch>();
const run = {
	id: "33333333-3333-4333-8333-333333333333",
	project_id: project,
	state: "sealed_complete",
	source: "client_reported",
	created_at: "2026-12-01T08:09:10.000Z",
	manifest: {
		runner: "synthetic",
		model: "finch",
		revision: "r14",
		arms: [
			{ arm: "base", build: "b1" },
			{ arm: "new", build: "b2" },
		],
	},
};
const detail = {
	...run,
	manifest: {
		...run.manifest,
		definitions: [
			{ name: "match", type: "boolean" },
			{ name: "duration", type: "numeric", unit: "ms" },
		],
	},
};
const list = {
	items: [run, { ...run, id: "upload", state: "uploading" }],
	next_cursor: null,
};
const change = (name: string, value: string) =>
	fireEvent.change(screen.getByLabelText(name), { target: { value } });
const submit = () => screen.getByRole("button", { name: "Compare" });
function draw(client: QueryClient, suspended = false) {
	return (
		<QueryClientProvider client={client}>
			<AuthRevalidationContext.Provider value={suspended}>
				<ExternalComparisonPage />
			</AuthRevalidationContext.Provider>
		</QueryClientProvider>
	);
}
beforeEach(() => {
	session.actor_id = "first";
	session.organization_id = "org";
	scope.selectedProjectId = project;
	scope.projects = [{ id: project }];
	vi.stubGlobal(
		"fetch",
		fetchMock
			.mockReset()
			.mockResolvedValueOnce(Response.json(list))
			.mockResolvedValueOnce(Response.json(detail)),
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
async function choose() {
	await screen.findByLabelText("Baseline run");
	expect(submit()).toBeDisabled();
	expect(fetchMock).toHaveBeenCalledTimes(1);
	change("Baseline run", run.id);
	change("Baseline arm", "base");
	change("Candidate 1 run", run.id);
	expect(
		(
			screen.getByLabelText("Candidate 1 arm") as HTMLSelectElement
		).querySelector('option[value="base"]'),
	).toBeDisabled();
	change("Candidate 1 arm", "new");
	await waitFor(() => expect(screen.getByLabelText("Metric")).toBeEnabled());
	expect(submit()).toBeDisabled();
	change("Metric", "match");
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(fetchMock.mock.calls[1]![0]).toBe(
		`/v1/external-evaluation-runs/${run.id}?project_id=${project}`,
	);
	expect(submit()).toBeEnabled();
	fireEvent.click(submit());
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
}

it("can select a run when creation time is unavailable", async () => {
	fetchMock
		.mockReset()
		.mockResolvedValueOnce(
			Response.json({ ...list, items: [{ ...run, created_at: "invalid" }] }),
		)
		.mockResolvedValueOnce(Response.json(detail));
	render(draw(new QueryClient()));
	const baseline = await screen.findByLabelText("Baseline run");
	expect(baseline.querySelector(`option[value="${run.id}"]`)).toHaveTextContent(
		"finch · r14",
	);
	change("Baseline run", run.id);
	expect(screen.getByText("Creation time unavailable")).toBeVisible();
	await waitFor(() => expect(screen.getByLabelText("Metric")).toBeEnabled());
});

it("opens an all-metrics comparison without choosing a metric and cancels across Projects", async () => {
	fetchMock.mockReturnValue(new Promise(() => {}));
	const client = new QueryClient();
	const view = render(draw(client));
	const picker = await screen.findByLabelText("Baseline run");
	expect(picker).toBeEnabled();
	const overview = screen.getByRole("button", { name: "Compare all metrics" });
	expect(overview).toBeDisabled();
	change("Baseline run", run.id);
	change("Baseline arm", "base");
	change("Candidate 1 run", run.id);
	change("Candidate 1 arm", "new");
	await waitFor(() => expect(overview).toBeEnabled());
	fireEvent.click(screen.getByRole("button", { name: "Add candidate" }));
	expect(overview).toBeDisabled();
	fireEvent.click(screen.getByRole("button", { name: "Remove Candidate 2" }));
	expect(submit()).toBeDisabled();
	fireEvent.click(overview);
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
	const [path, init] = fetchMock.mock.calls[2]!;
	expect(path).toBe(
		`/v1/external-evaluation-runs/compare?project_id=${project}`,
	);
	expect(JSON.parse(String(init!.body))).toEqual({
		version: "comparison.v1",
		view: "overview",
		baseline: { run_id: run.id, arm: "base" },
		candidates: [{ run_id: run.id, arm: "new" }],
	});
	expect(screen.getByRole("status")).toHaveTextContent("Loading all metrics");
	scope.selectedProjectId = "second";
	scope.projects = [{ id: "second" }];
	view.rerender(draw(client));
	expect(init!.signal!.aborted).toBe(true);
	expect(screen.queryByText("Loading all metrics…")).not.toBeInTheDocument();
});

it.each(["actor", "organization", "project", "suspension"])(
	"dispatches only on request and cancels on %s",
	async (boundary) => {
		const client = new QueryClient();
		fetchMock.mockReturnValue(new Promise(() => {}));
		const view = render(draw(client));
		await choose();
		const [path, init] = fetchMock.mock.calls[2]!;
		expect(path).toBe(
			`/v1/external-evaluation-runs/compare?project_id=${project}`,
		);
		expect(init!.method).toBe("POST");
		expect(JSON.parse(String(init!.body))).toMatchObject({
			version: "comparison.v1",
			baseline: { run_id: run.id, arm: "base" },
			candidates: [{ run_id: run.id, arm: "new" }],
			metric: "match",
		});
		if (boundary === "actor") session.actor_id = "second";
		if (boundary === "organization") session.organization_id = "second";
		if (boundary === "project") {
			scope.selectedProjectId = "second";
			scope.projects = [{ id: "second" }];
		}
		view.rerender(draw(client, boundary === "suspension"));
		expect(init!.signal!.aborted).toBe(true);
		expect(screen.queryByDisplayValue("base")).not.toBeInTheDocument();
	},
);

it.each([403, 404])(
	"does not disclose denial details for %i",
	async (status) => {
		fetchMock.mockResolvedValueOnce(
			Response.json({ message: "internal detail" }, { status }),
		);
		render(draw(new QueryClient()));
		await choose();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Evidence unavailable in this project.",
		);
		expect(screen.queryByText(/internal detail/)).toBeNull();
		expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
	},
);

it.each([403, 404])(
	"loads a fresh picker after editing a comparison denied with %i",
	async (status) => {
		let release: (response: Response) => void = () => {};
		const freshList = new Promise<Response>((resolve) => {
			release = resolve;
		});
		fetchMock
			.mockResolvedValueOnce(Response.json({}, { status }))
			.mockReturnValueOnce(freshList);
		render(draw(new QueryClient()));
		await choose();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Evidence unavailable in this project.",
		);
		fireEvent.click(screen.getByRole("button", { name: "Edit selection" }));
		try {
			expect(screen.queryByLabelText("Baseline run")).not.toBeInTheDocument();
			expect(screen.queryByText(/finch/)).not.toBeInTheDocument();
			expect(screen.getByRole("status")).toHaveTextContent(
				"Loading external runs",
			);
			await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
			expect(fetchMock.mock.calls[3]![0]).toBe(
				`/v1/external-evaluation-runs?project_id=${project}&limit=6`,
			);
		} finally {
			release(
				Response.json({
					items: [
						{
							...run,
							id: "only-current-run",
							manifest: { ...run.manifest, model: "current" },
						},
					],
					next_cursor: null,
				}),
			);
		}
		const baseline = await screen.findByLabelText("Baseline run");
		expect(baseline).toHaveValue("");
		expect(baseline.querySelector(`option[value="${run.id}"]`)).toBeNull();
		expect(
			baseline.querySelector('option[value="only-current-run"]'),
		).toHaveTextContent("current");
		expect(submit()).toBeDisabled();
		expect(fetchMock).toHaveBeenCalledTimes(4);
	},
);

it("does not present a cached attempt link during a rapid telemetry return", async () => {
	const client = new QueryClient();
	const baseline = { run_id: run.id, arm: "base" };
	const target = {
		...baseline,
		item_key: "a",
		trial_index: 0,
		attempt_index: 0,
	};
	const comparison: Selection = {
		version: "comparison.v1",
		baseline,
		candidates: [{ run_id: run.id, arm: "new" }],
		metric: "match",
	};
	const side = {
		...baseline,
		state: run.state,
		build: "b1",
		manifest: detail.manifest,
		summary: {
			coverage: {
				planned: 1,
				eligible: 1,
				omitted: 0,
				missing: 0,
				excluded: 0,
				failed: 0,
				unavailable: 0,
			},
			denominator: 1,
			omitted: 0,
			distinct_items: 1,
			rate: 1,
			true_count: 1,
		},
	};
	const response = (trace: { trace_id: string } | null) =>
		Response.json({
			project_id: project,
			source: "client_reported",
			view: "evidence",
			version: comparison.version,
			metric: comparison.metric,
			baseline: side,
			candidates: [
				{
					...side,
					arm: "new",
					build: "b2",
					comparison: {
						compatibility: "strict",
						reasons: [],
						both_supplied: 1,
						paired: 1,
						shared: 1,
						baseline_only: 0,
						candidate_only: 0,
						delta: null,
					},
				},
			],
			rows: [],
			next_cursor: null,
			evidence: {
				run_id: run.id,
				trial: {
					...target,
					category: "tasks",
					latest_attempt_index: 0,
					attempts: [
						{
							...target,
							id: "attempt",
							outcome: "measured",
							scores: [{ name: "match", type: "boolean", value: true }],
							received_at: run.created_at,
							trace,
						},
					],
				},
			},
		});
	const first = response({ trace_id: "1234567890abcdef1234567890abcdef" });
	const pending = Promise.withResolvers<Response>();
	fetchMock
		.mockReset()
		.mockResolvedValueOnce(first)
		.mockReturnValueOnce(pending.promise);
	const view = (returning: boolean) => (
		<QueryClientProvider client={client}>
			<Results
				key={String(returning)}
				scope={["external-runs", "actor", "org", project]}
				selection={comparison}
				levels={[{ filter: { view: "evidence", target }, trail: firstPage }]}
				setLevels={vi.fn()}
				edit={vi.fn()}
				remember={vi.fn()}
				onUnavailable={vi.fn()}
				restoreFocus={returning}
			/>
		</QueryClientProvider>
	);
	const rendered = render(view(false));
	await screen.findByRole("link", { name: "Open trace" });
	// Remount synchronously, before the zero-delay garbage collector can run.
	rendered.rerender(view(true));
	expect(screen.queryByRole("link", { name: "Open trace" })).toBeNull();
	expect(screen.getByRole("status")).toHaveTextContent("Loading attempts");
	expect(fetchMock).toHaveBeenCalledTimes(2);
	pending.resolve(response(null));
	expect(await screen.findByText("No trace available")).toBeVisible();
	expect(screen.queryByRole("link", { name: "Open trace" })).toBeNull();
	expect(document.activeElement).toContainElement(
		screen.getByText("No trace available"),
	);
});

it("bounds cursor memory while preserving a path to the first page", () => {
	const change = vi.fn();
	const cursors = Array.from({ length: 64 }, (_, i) => `cursor${i}`);
	const view = render(
		<ComparisonPages
			label="items"
			loading={false}
			trail={{ page: 65, cursors }}
			next="cursor64"
			change={change}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Next items" }));
	const trail = change.mock.calls[0]![0];
	expect(trail).toEqual({
		page: 66,
		cursors: [...cursors.slice(1), "cursor64"],
	});
	view.rerender(
		<ComparisonPages
			label="items"
			loading={false}
			trail={trail}
			next="cursor22"
			change={change}
		/>,
	);
	expect(screen.getByRole("button", { name: "Next items" })).toBeDisabled();
	fireEvent.click(screen.getByRole("button", { name: "First page" }));
	expect(change).toHaveBeenLastCalledWith(firstPage);
});

it.each([0, 1234567890123456, "not-a-child", "0000000000000000"])(
	"keeps measurements but refuses a malformed observation %s",
	(observation) => {
		render(
			<AttemptResult
				attempt={{
					arm: "control",
					item_key: "a",
					trial_index: 0,
					attempt_index: 0,
					id: "a",
					reported_by_actor_id: "actor",
					batch_id: "b",
					received_at: "",
					outcome: "measured",
					scores: [{ name: "match", type: "boolean", value: false }],
					trace: {
						trace_id: "1234567890abcdef1234567890abcdef",
						observation_id: observation as string,
					},
				}}
			/>,
		);
		expect(screen.getByText("false")).toBeInTheDocument();
		expect(screen.getByText("No trace available")).toBeInTheDocument();
	},
);
