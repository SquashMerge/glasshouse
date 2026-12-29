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
import { ExternalComparisonPage } from "../../src/routes/external-comparison";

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
	Link: () => null,
	useLocation: () => ({ state: {} }),
}));
const fetchMock = vi.fn<typeof fetch>();
const run = {
	id: "33333333-3333-4333-8333-333333333333",
	project_id: project,
	state: "sealed_complete",
	source: "client_reported",
	manifest: {
		runner: "synthetic",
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
