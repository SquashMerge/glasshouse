import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthRevalidationContext } from "../../src/components/AuthGate";
import { ExternalHistoryPage } from "../../src/routes/external-history";

const project = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
let session = { actor_id: "actor", organization_id: "org" };
let selected = project;
vi.mock("../../src/lib/auth", async (original) => ({
	...(await original<typeof import("../../src/lib/auth")>()),
	getAuthSession: () => session,
}));
vi.mock("../../src/components/ProjectProvider", () => ({
	useProjectSelection: () => ({
		projects: [{ id: selected }],
		selectedProjectId: selected,
		isLoading: false,
	}),
}));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
		<a href={to}>{children}</a>
	),
	useLocation: () => ({ state: { __TSR_key: "entry" } }),
}));
const fetchMock = vi.fn<typeof fetch>();
const coverage = {
	planned: 1,
	observed: 1,
	eligible: 1,
	missing: 0,
	failed: 0,
	excluded: 0,
	unavailable: 0,
};
const time = "2026-11-01T00:00:00.000Z";
const run = {
	id: other,
	project_id: project,
	reported_by_actor_id: other,
	sealed_by_actor_id: other,
	source: "client_reported",
	state: "sealed_complete",
	created_at: time,
	sealed_at: time,
	predecessor_id: null,
	coverage,
	manifest: {
		version: "external.v1",
		runner: "synthetic",
		host: "lab",
		scorer: "match",
		protocol: "one-turn",
		options: "none",
		model: "small",
		revision: "v2",
		corpus: "orders",
		arms: [{ arm: "control", build: "b1" }],
	},
};
const policy = {
	name: "time",
	version: "v1",
	role: "performance",
	direction: "lower",
	aggregation: "median",
};
const definition = { name: "time", type: "numeric", unit: "ms" };
const declaration = {
	version: "paired.v1",
	suite: "routing",
	scenario: "support",
	runner_revision: "v1",
	scorer_revision: "v2",
	corpus_revision: "v3",
	treatment: "arm_build",
	pairing: "item_trial",
	denominator: "supplied_measured_trials",
	metrics: [policy],
};
const detail = {
	...run,
	manifest: {
		...run.manifest,
		comparison: declaration,
		definitions: [definition],
		items: [{ item_key: "a", category: "b" }],
	},
};
const blank = {
	version: "history.v1",
	project_id: project,
	source: run.source,
	metric: { ...policy, ...definition },
	selector: {
		suite: "routing",
		scenario: "support",
		candidate_arm: "custom",
		build: null,
		limit: 4,
	},
	baseline: {
		run_id: other,
		arm: "control",
		build: "b1",
		sealed_at: time,
		state: "sealed_complete",
		coverage,
		denominator: 1,
		omitted: 0,
		distinct_items: 1,
		compatibility: "compatible",
		reasons: [],
		summary: {
			mean: 1,
			median: 1,
			p25: 1,
			p75: 1,
			p90: 1,
			rate: null,
			true_count: null,
			descriptive_wilson_95: null,
		},
	},
	points: [],
	scanned_seals: 1,
	next_cursor: null,
};
const list = { items: [run], next_cursor: null };
const change = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) =>
	fireEvent.click(screen.getByRole("button", { name }));
function view(client: QueryClient, suspended = false) {
	return (
		<QueryClientProvider client={client}>
			<AuthRevalidationContext.Provider value={suspended}>
				<ExternalHistoryPage />
			</AuthRevalidationContext.Provider>
		</QueryClientProvider>
	);
}
beforeEach(() => {
	selected = project;
	session = { actor_id: "actor", organization_id: "org" };
	vi.stubGlobal(
		"fetch",
		fetchMock.mockReset().mockResolvedValueOnce(Response.json(list)),
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});
async function choose() {
	await screen.findByRole("option", { name: /synthetic/ });
	change("Baseline run", other);
	await waitFor(() =>
		expect(screen.getByLabelText("Baseline arm")).toBeEnabled(),
	);
	change("Baseline arm", "control");
	change("Metric", "time");
	change("Candidate arm", "custom");
	press("View history");
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
}
it("exhaustion of an empty traversal does not answer the recording question", async () => {
	fetchMock
		.mockResolvedValueOnce(Response.json(detail))
		.mockResolvedValueOnce(Response.json(blank));
	render(view(new QueryClient()));
	await choose();
	expect(await screen.findByText(/End of retained seals/)).toHaveTextContent(
		"not submission status",
	);
	expect(screen.queryByText(/No match\./)).toBeNull();
	expect(screen.queryByText("Load older")).toBeNull();
	expect(screen.getByText("Sealed history")).toHaveFocus();
});
it.each([
	{
		comparison: {
			...declaration,
			metrics: [{ ...policy, aggregation: "rate" }],
		},
	},
	{
		comparison: {
			...declaration,
			metrics: [{ ...policy, direction: "unordered" }],
		},
	},
	{ comparison: { ...declaration, metrics: [{ ...policy, version: "" }] } },
	{ comparison: { ...declaration, metrics: [{ ...policy, name: "unbound" }] } },
	{ definitions: [{ ...definition, unit: undefined }] },
	{ definitions: [{ ...definition, allowed_values: [1, 1] }] },
	{ arms: [{ arm: "control", build: "b1", extra: true }] },
])(
	"rejects invalid baseline declaration before offering a metric: %j",
	async (patch) => {
		fetchMock.mockResolvedValueOnce(
			Response.json({ ...detail, manifest: { ...detail.manifest, ...patch } }),
		);
		render(view(new QueryClient()));
		await screen.findByRole("option", { name: /synthetic/ });
		change("Baseline run", other);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not load",
		);
		expect(screen.getByLabelText("Metric")).toBeDisabled();
		expect(screen.getByRole("button", { name: "View history" })).toBeDisabled();
		expect(fetchMock).toHaveBeenCalledTimes(2);
	},
);
it("disables undeclared baselines and keeps revision lookup independent", async () => {
	fetchMock
		.mockResolvedValueOnce(
			Response.json({
				...detail,
				manifest: { ...detail.manifest, comparison: undefined },
			}),
		)
		.mockResolvedValueOnce(
			Response.json(
				{ status: "indeterminate", retryable: true },
				{ status: 503 },
			),
		)
		.mockResolvedValueOnce(
			Response.json({
				project_id: project,
				source: run.source,
				version: "revision-status.v1",
				selector: {
					suite: "routing",
					scenario: "support",
					arm: "x",
					build: "b2",
				},
				status: "no_match",
				run: null,
			}),
		);
	render(view(new QueryClient()));
	await screen.findByRole("option", { name: /synthetic/ });
	change("Baseline run", other);
	await screen.findByText(/No pairing declaration/);
	expect(screen.getByLabelText("Baseline arm")).toBeDisabled();
	change("Suite", "routing");
	change("Scenario", "support");
	change("Revision arm", "x");
	change("Revision build", "b2");
	press("Check revision");
	await screen.findByText(/^Indeterminate/);
	expect(screen.queryByText(/^No match\./)).toBeNull();
	press("Retry");
	await screen.findByText(/^No match\./);
	change("Revision arm", "y");
	expect(screen.queryByText(/^No match\./)).toBeNull();
});
it.each([
	"actor",
	"organization",
	"session",
	"Project",
	"suspension",
	"metric",
	"arm",
	"build",
])("aborts current history on %s", async (boundary) => {
	fetchMock
		.mockResolvedValueOnce(Response.json(detail))
		.mockReturnValue(new Promise(() => {}));
	const client = new QueryClient(),
		mounted = render(view(client));
	await choose();
	const signal = fetchMock.mock.calls[2]![1]!.signal!;
	expect(signal.aborted).toBe(false);
	if (boundary === "actor") session.actor_id = "new";
	if (boundary === "organization") session.organization_id = "new";
	if (boundary === "session") session = { ...session };
	if (boundary === "Project") selected = other;
	if (boundary === "metric") change("Metric", "");
	if (boundary === "arm") change("Candidate arm", "pilot");
	if (boundary === "build") change("Exact build (optional)", "b2");
	mounted.rerender(view(client, boundary === "suspension"));
	expect(signal.aborted).toBe(true);
	expect(screen.queryByText("Sealed history")).toBeNull();
});
it.each([403, 404])(
	"clears options and cancels concurrent revision on history denial %i",
	async (status) => {
		let resolve!: (response: Response) => void;
		fetchMock
			.mockResolvedValueOnce(Response.json(detail))
			.mockReturnValueOnce(
				new Promise((r) => {
					resolve = r;
				}),
			)
			.mockReturnValueOnce(new Promise(() => {}))
			.mockResolvedValueOnce(Response.json(list));
		render(view(new QueryClient()));
		await choose();
		change("Suite", "routing");
		change("Scenario", "support");
		change("Revision arm", "x");
		change("Revision build", "b2");
		press("Check revision");
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
		resolve(Response.json({ message: "private diagnostic" }, { status }));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Evidence unavailable",
		);
		expect(screen.queryByText(/private diagnostic|synthetic/)).toBeNull();
		await waitFor(() =>
			expect(fetchMock.mock.calls[3]![1]!.signal!.aborted).toBe(true),
		);
		press("Retry");
		await screen.findByRole("option", { name: /synthetic/ });
		expect(screen.getByLabelText("Baseline run")).toHaveValue("");
	},
);
it("aborts revision on an exact-label edit without a baseline", async () => {
	fetchMock.mockReturnValue(new Promise(() => {}));
	render(view(new QueryClient()));
	change("Suite", "routing");
	change("Scenario", "support");
	change("Revision arm", "x");
	change("Revision build", "b2");
	press("Check revision");
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
	change("Scenario", "Support");
	expect(fetchMock.mock.calls[1]![1]!.signal!.aborted).toBe(true);
});
