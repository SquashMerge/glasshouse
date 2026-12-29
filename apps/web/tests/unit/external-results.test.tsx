import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExternalResults } from "../../src/routes/external-results";
import { AuthRevalidationContext } from "../../src/components/AuthGate";

const project = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const session = { organization_id: "organization", actor_id: "first" };
const selection = {
	projects: [{ id: project }],
	selectedProjectId: project,
	isLoading: false,
};

vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
		<a href={to}>{children}</a>
	),
	Navigate: ({ to }: { to: string }) => <span>{to}</span>,
}));
vi.mock("../../src/components/ProjectProvider", () => ({
	useProjectSelection: () => selection,
}));
vi.mock("../../src/lib/auth", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/lib/auth")>()),
	getAuthSession: () => session,
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
	selection.isLoading = false;
	selection.selectedProjectId = project;
	selection.projects = [{ id: project }];
	session.actor_id = "first";
	vi.stubGlobal("fetch", fetchMock.mockReset());
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function view(client: QueryClient, id?: string) {
	return (
		<QueryClientProvider client={client}>
			<ExternalResults key={id} runId={id} />
		</QueryClientProvider>
	);
}

it("offers Compare and History on the list without loading details", async () => {
	fetchMock.mockResolvedValueOnce(
		Response.json({ items: [], next_cursor: null }),
	);
	render(view(new QueryClient()));
	await screen.findByText("No external runs yet");
	expect(screen.getByRole("link", { name: "Compare" })).toHaveAttribute(
		"href",
		"/evaluations/external/compare",
	);
	expect(screen.getByRole("link", { name: "History" })).toHaveAttribute(
		"href",
		"/evaluations/external/history",
	);
	expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("cancels discovery while authority is suspended even with a retained project", async () => {
	const client = new QueryClient();
	fetchMock.mockReturnValueOnce(new Promise(() => {}));
	const draw = (blocked: boolean) => (
		<AuthRevalidationContext.Provider value={blocked}>
			{view(client)}
		</AuthRevalidationContext.Provider>
	);
	const page = render(draw(false));
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
	page.rerender(draw(true));
	expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
});

it("waits for an authorized Project and cancels a pending page on identity change", async () => {
	const client = new QueryClient();
	selection.projects = [];
	fetchMock.mockReturnValueOnce(new Promise(() => {}));
	const page = render(view(client));
	expect(screen.getByRole("status")).toHaveTextContent("Select a project");
	expect(fetchMock).not.toHaveBeenCalled();
	selection.projects = [{ id: project }];
	page.rerender(view(client));
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
	const signal = fetchMock.mock.calls[0]![1]!.signal!;
	expect(signal.aborted).toBe(false);
	fetchMock.mockResolvedValueOnce(
		Response.json({ items: [], next_cursor: null }),
	);
	session.actor_id = "second";
	page.rerender(view(client));
	expect(await screen.findByText("No external runs yet")).toBeVisible();
	expect(signal.aborted).toBe(true);
	expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("does not reissue a detail request in a different Project after revalidation", async () => {
	const client = new QueryClient();
	fetchMock.mockReturnValueOnce(new Promise(() => {}));
	const page = render(view(client, runId));
	await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
	selection.isLoading = true;
	page.rerender(view(client, runId));
	expect(screen.getByRole("status")).toHaveTextContent("Loading project");
	selection.isLoading = false;
	selection.projects = [{ id: other }];
	selection.selectedProjectId = other;
	page.rerender(view(client, runId));
	expect(screen.getByText("/evaluations/external")).toBeVisible();
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
});

it("rejects a page for a different parent without exposing any of its evidence", async () => {
	fetchMock
		.mockResolvedValueOnce(Response.json({ id: runId, project_id: project }))
		.mockResolvedValueOnce(
			Response.json({ run_id: other, project_id: project }),
		);
	render(view(new QueryClient(), runId));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Could not load external results.",
	);
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(screen.queryByText(other)).not.toBeInTheDocument();
});
