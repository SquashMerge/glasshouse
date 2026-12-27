import { expect, test, type Page } from "@playwright/test";
import {
	externalPath,
	seedExternalResults,
} from "../fixtures/external-results";
import { loginAndSelectE2eProject, selectProject } from "./project-fixture";

async function fits(page: Page) {
	const main = page.getByRole("main");
	await expect
		.poll(() => main.evaluate((el) => el.scrollWidth - el.clientWidth))
		.toBe(0);
}

test("external runs retain indexed evidence, live trace scope and Project isolation", async ({
	page,
	request,
}) => {
	test.setTimeout(60_000);
	const project = await loginAndSelectE2eProject(page);
	const other = await selectProject(
		page,
		"E2E Other Project",
		"e2e-other-project",
	);
	await selectProject(page, project.name, project.slug);
	const { partial, complete, oldest, trace, foreign, attempts, lastItem } =
		await seedExternalResults(request, project.id, other.id);
	const calls: URL[] = [];
	const managedCallsFromExternal: string[] = [];
	page.on("request", (req) => {
		const url = new URL(req.url());
		if (url.pathname.startsWith("/v1/")) calls.push(url);
		if (
			new URL(page.url()).pathname.startsWith("/evaluations/external") &&
			/^\/v1\/(evaluations|datasets|experiments|evaluation-runs)(\/|$)/.test(
				url.pathname,
			)
		)
			managedCallsFromExternal.push(url.pathname);
	});
	const main = page.getByRole("main");
	const link = (name: string) => main.getByRole("link", { name, exact: true });
	const button = (name: string) =>
		main.getByRole("button", { name, exact: true });
	const run = (id: string) =>
		main.locator(`a[href="/evaluations/external/${id}"]`);
	const trial = (key: string) =>
		main
			.getByRole("article")
			.filter({ has: page.getByRole("heading", { name: key, exact: true }) });
	const managed = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === "/v1/evaluations/compatibility",
	);
	await page.goto("/evaluations");
	expect((await managed).ok()).toBe(true);
	await expect(button("Run evaluation")).toBeVisible();
	expect(calls.some((u) => u.pathname.startsWith(externalPath))).toBe(false);
	calls.length = 0;
	await expect(link("External")).toBeVisible();
	await link("External").press("Enter");
	await expect(
		main.getByRole("heading", { name: "External runs" }),
	).toBeVisible();
	await expect(run(partial)).toBeVisible();
	await expect(button("Run evaluation")).toHaveCount(0);
	await expect(
		main.getByText("Sealed partial", { exact: true }).first(),
	).toBeVisible();
	await expect(
		main.getByText("Sealed complete", { exact: true }).first(),
	).toBeVisible();
	await expect(
		main.getByText("Uploading", { exact: true }).first(),
	).toBeVisible();
	await expect(run(oldest)).toHaveCount(0);
	await button("Next runs").click();
	await expect(run(oldest)).toBeVisible();
	await button("Previous runs").click();
	await run(complete).click();
	await expect(trial("returns")).toContainText("false");
	await expect(trial("returns").getByRole("link")).toHaveCount(0);
	await link("Back to external runs").click();
	await run(partial).click();
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	const detail = page.url();
	for (const label of [
		"Planned 7",
		"Observed 5",
		"Eligible 2",
		"Excluded 1",
		"Missing 2",
		"Failed 1",
		"Unavailable 1",
	]) {
		await expect(main.getByLabel("Coverage", { exact: true })).toContainText(
			label,
		);
	}
	for (const pin of [
		"routing-suite",
		"route-match-v2",
		"finch-small",
		"single-turn",
		"r14",
		"build-26",
	])
		await expect(main.getByLabel("Provenance")).toContainText(pin);
	const first = trial("returns");
	for (const value of [
		"support",
		"standard",
		"Trial 0",
		"Measured",
		"false",
		"0 ms",
		"billing",
		"numeric",
		"categorical",
		"boolean",
	])
		await expect(first).toContainText(value);
	for (const [key, status] of [
		["shipping", "Failed"],
		["exchange", "Unavailable"],
		["invoice", "Excluded"],
		["refund", "Not reported"],
	] as const) {
		await expect(trial(key)).toContainText(status);
		await expect(trial(key).getByRole("link")).toHaveCount(0);
	}
	await expect(trial("tracking").getByRole("link")).toHaveAttribute(
		"href",
		`/observability/traces/${trace.trace_id}`,
	);
	await expect(main).not.toContainText(foreign.trace_id);
	const history = first.locator("details");
	await history.locator("summary").press("Enter");
	await expect(history.getByText("Attempt 3 · Latest")).toBeVisible();
	await expect(history.getByText("Attempt 1 · Earlier")).toBeVisible();
	await expect(history).toContainText("Failed");
	for (const [index, attempt] of attempts.entries())
		await expect(history.locator("time").nth(index)).toHaveAttribute(
			"datetime",
			attempt.received_at,
		);
	await history.locator("summary").press("Enter");
	const traceEvents = () =>
		calls.filter((u) => u.pathname === `/v1/traces/${trace.trace_id}/events`);
	const expectSelection = async (id: string) => {
		await expect(
			main.getByRole("treeitem", { selected: true }),
		).toHaveAttribute("data-observation-id", id);
		await expect(main.getByTestId("observation-detail")).toHaveAttribute(
			"data-observation-id",
			id,
		);
	};
	await first.getByRole("link", { name: "Open trace" }).click();
	await expect(page.getByTestId("trace-header")).toContainText(trace.trace_id);
	await expectSelection(trace.observation_id);
	const traceUrl = page.url();
	const root = main.getByRole("treeitem", { level: 1 });
	const child = main.getByRole("treeitem", { level: 2 });
	await expect(child).toHaveAttribute(
		"data-observation-id",
		trace.observation_id,
	);
	const rootId = (await root.getAttribute("data-observation-id"))!;
	expect(rootId).toMatch(/^[a-f0-9]{16}$/);
	expect(rootId).not.toBe(trace.observation_id);
	await root.getByText("synthetic-routing", { exact: true }).click();
	await expectSelection(rootId);
	await root.press("ArrowDown");
	await expect(child).toBeFocused();
	await expectSelection(rootId);
	await page.keyboard.press("Enter");
	await expectSelection(trace.observation_id);
	await root.getByTestId("waterfall-bar").click();
	await expectSelection(rootId);
	await expect(page).toHaveURL(traceUrl);
	const initialStreams = traceEvents().length;
	expect(initialStreams).toBeGreaterThan(0);
	await page.goBack();
	await expect(page).toHaveURL(detail);
	await expect(first).toBeVisible();
	await page.goForward();
	await expect(page).toHaveURL(traceUrl);
	await expect(page.getByTestId("trace-header")).toContainText(trace.trace_id);
	await expectSelection(trace.observation_id);
	expect(traceEvents().length).toBeGreaterThan(initialStreams);
	for (const u of traceEvents())
		expect(u.searchParams.getAll("project_id")).toEqual([project.id]);
	await page.goBack();
	await expect(first).toBeVisible();
	for (const width of [1024, 375, 320]) {
		await page.setViewportSize({ width, height: 812 });
		await fits(page);
	}
	await history.locator("summary").click();
	await fits(page);
	await button("Next trials").click();
	await expect(trial(lastItem)).toBeVisible();
	await fits(page);
	await button("Previous trials").click();
	await expect(first).toBeVisible();
	await link("Back to external runs").click();
	await expect(run(partial)).toBeVisible();
	await fits(page);
	expect(managedCallsFromExternal).toEqual([]);
	expect(calls.some((u) => u.pathname.includes(foreign.trace_id))).toBe(false);
	const reads = calls.filter((u) => u.pathname.startsWith(externalPath));
	expect(
		reads.some(
			(u) =>
				u.pathname === `${externalPath}/${partial}/trials` &&
				u.searchParams.has("cursor"),
		),
	).toBe(true);
	for (const u of reads)
		expect(u.searchParams.getAll("project_id")).toEqual([project.id]);
	await page.setViewportSize({ width: 1440, height: 900 });
	// Delay the real second page until after switching scope. Never mock evidence.
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	let ready!: () => void;
	const pending = new Promise<void>((resolve) => {
		ready = resolve;
	});
	const delayed = (url: URL) =>
		url.pathname === externalPath && url.searchParams.has("cursor");
	await page.route(delayed, async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		ready();
		await wait;
		await route.fulfill({ response });
	});
	await button("Next runs").click();
	await pending;
	calls.length = 0;
	try {
		await selectProject(page, other.name, other.slug);
		await expect(main.getByText("No external runs yet")).toBeVisible();
	} finally {
		release();
	}
	await page.unrouteAll({ behavior: "wait" });
	await expect(run(oldest)).toHaveCount(0);
	await page.goto(detail);
	await expect(
		main.getByText("Evidence unavailable in this project."),
	).toBeVisible();
	await expect(main).not.toContainText(partial);
	await expect(main).not.toContainText("routing-suite");
	const otherReads = calls.filter((u) => u.pathname.startsWith(externalPath));
	expect(otherReads.map((u) => u.pathname)).toEqual([
		externalPath,
		`${externalPath}/${partial}`,
	]);
	for (const u of otherReads) {
		expect(u.searchParams.getAll("project_id")).toEqual([other.id]);
		expect(u.searchParams.has("cursor")).toBe(false);
	}
	await link("Back to external runs").click();
	await expect(main.getByText("No external runs yet")).toBeVisible();
	await page.route(`**${externalPath}?*`, (route) => route.abort(), {
		times: 1,
	});
	await selectProject(page, project.name, project.slug);
	await button("Retry").click();
	await expect(run(partial)).toBeVisible();
	await run(partial).click();
	await expect(first).toBeVisible();
	calls.length = 0;
	await selectProject(page, other.name, other.slug);
	await expect(main.getByText("No external runs yet")).toBeVisible();
	expect(calls.some((u) => u.href.includes(partial))).toBe(false);
	await link("Managed").click();
	await expect(button("Run evaluation")).toBeVisible();
});
