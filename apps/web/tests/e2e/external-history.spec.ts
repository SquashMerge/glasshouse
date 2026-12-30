import { expect, test, type Page, type Request } from "@playwright/test";
import { controls, seedComparison } from "../fixtures/external-comparison";
import { seedHistory } from "../fixtures/external-history";
import { externalPath } from "../fixtures/external-results";
import { loginAndSelectE2eProject, selectProject } from "./project-fixture";

const historyPath = `${externalPath}/history`;
const comparePath = `${externalPath}/compare`;
const revisionPath = `${externalPath}/revision-status`;
type Fixture = Awaited<ReturnType<typeof seedHistory>>;
async function fits(page: Page) {
	const main = page.getByRole("main");
	await expect
		.poll(() => main.evaluate((el) => el.scrollWidth - el.clientWidth))
		.toBe(0);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - innerWidth,
		),
	).toBe(0);
	expect(
		await main.locator("input,select,button").evaluateAll((nodes) =>
			nodes.every((n) => {
				const rect = n.getBoundingClientRect();
				return rect.left >= 0 && rect.right <= innerWidth + 1;
			}),
		),
	).toBe(true);
	if (new URL(page.url()).pathname.endsWith("/history")) {
		const fields = await main.locator("form label").evaluateAll((labels) =>
			labels.map((label) => {
				const rect = (
					label as HTMLLabelElement
				).control!.getBoundingClientRect();
				return {
					gap: rect.top - label.getBoundingClientRect().bottom,
					left: rect.left,
				};
			}),
		);
		expect(fields.length).toBeGreaterThan(0);
		expect(fields.every((f) => f.gap >= 8)).toBe(true);
		if (page.viewportSize()!.width <= 375)
			expect(new Set(fields.map((f) => f.left)).size).toBe(1);
	}
}
async function inspect(page: Page, label: string, target: string) {
	for (const width of [1440, 1024, 375, 320]) {
		await page.setViewportSize({ width, height: width === 1440 ? 900 : 812 });
		await fits(page);
		if (
			process.env.HISTORY_CAPTURE === "1" &&
			(width === 1440 || width === 320)
		) {
			const anchor = page.locator(target).first();
			await anchor.evaluate((el) => {
				const main = el.closest("main")!;
				main.scrollTop += el.getBoundingClientRect().top - 24;
			});
			await expect(anchor).toBeInViewport();
			await page.screenshot({
				path: test
					.info()
					.outputPath(`${width === 1440 ? "desktop" : "phone"}-${label}.png`),
				animations: "disabled",
			});
		}
	}
	await page.setViewportSize({ width: 1440, height: 900 });
}
async function choose(page: Page, data: Fixture) {
	const { field, button, side } = controls(page);
	await side("Baseline", data.baseline, "control");
	await field("Metric").selectOption("latency");
	await expect(button("View history")).toBeDisabled();
	await field("Candidate arm").fill("pilot");
}

async function openHistory(page: Page, baseline: string) {
	const { main, field, button } = controls(page);
	await page
		.getByRole("link", { name: "Evaluations", exact: true })
		.press("Enter");
	await main
		.getByRole("link", { name: "External", exact: true })
		.press("Enter");
	await expect(
		main.locator(`a[href="/evaluations/external/${baseline}"]`),
	).toBeVisible();
	await expect(
		main.getByRole("link", { name: "Compare", exact: true }),
	).toBeVisible();
	const history = main.getByRole("link", { name: "History", exact: true });
	await expect(history).toHaveCount(1);
	await history.press("Enter");
	await expect(page).toHaveURL(/\/evaluations\/external\/history$/);
	await expect(field("Baseline run")).toHaveValue("");
	await expect(button("View history")).toBeDisabled();
}

test("signed-in Evaluations opens History without an implicit baseline", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const data = await seedHistory(request, project.id);
	await openHistory(page, data.baseline);
	const { field, button, main } = controls(page);
	await expect(
		field("Baseline run").locator(`option[value="${data.uploading}"]`),
	).toBeDisabled();
	await inspect(page, "default", "main h1");
	let details = 0;
	page.on("request", (req) => {
		if (new URL(req.url()).pathname === `${externalPath}/${data.baseline}`)
			details++;
	});
	await choose(page, data);
	const history: unknown[] = [],
		comparisons: unknown[] = [];
	page.on("request", (req) => {
		const url = new URL(req.url());
		if (!url.pathname.startsWith(externalPath)) return;
		expect(url.searchParams.getAll("project_id")).toEqual([project.id]);
		if (req.method() === "GET") return;
		expect(req.method()).toBe("POST");
		expect(req.headers()["idempotency-key"]).toBeUndefined();
		if (url.pathname === historyPath) history.push(req.postDataJSON());
		else {
			expect(url.pathname).toBe(`${externalPath}/compare`);
			comparisons.push(req.postDataJSON());
		}
	});
	await button("Next runs").press("Enter");
	await expect(main.getByText("Page 2", { exact: true })).toBeVisible();
	await expect(field("Baseline run")).toHaveValue(data.baseline);
	await expect(field("Metric")).toHaveValue("latency");
	expect(history).toHaveLength(0);
	await button("View history").press("Enter");
	const list = main.getByRole("list", { name: "Sealed runs" });
	const rows = list.getByRole("listitem");
	await expect(rows).toHaveCount(4);
	expect(details).toBe(1);
	await expect(
		main.getByRole("heading", { name: "Sealed history" }),
	).toBeFocused();
	const baseline = { run_id: data.baseline, arm: "control" };
	const query = {
		version: "history.v1",
		baseline,
		metric: "latency",
		candidate_arm: "pilot",
		limit: 4,
	};
	expect(history).toEqual([query]);
	await expect(rows.nth(0)).toContainText(data.latest);
	await expect(rows.nth(1)).toContainText(data.partial);
	for (const text of [
		"Sealed partial",
		"Median 0 ms",
		"1 supplied / 6 planned",
		"1 omitted",
		"1 missing",
		"1 excluded",
		"1 failed",
		"1 unavailable",
	])
		await expect(rows.nth(1)).toContainText(text);
	await expect(rows.nth(2)).toContainText("scorer revision");
	await expect(rows.nth(3)).toContainText("Same build as baseline");
	const plot = main.getByRole("figure", {
		name: "Compatible values by seal time",
	});
	await expect(plot.locator("circle")).toHaveCount(3);
	await expect(plot.locator("path,polyline")).toHaveCount(0);
	await expect(list.getByRole("link", { name: /^Compare/ })).toHaveCount(1);
	await expect(main).not.toContainText(/regressed|winner|passed|improved/i);
	await inspect(page, "opened", "#history-result");
	const older = button("Load older");
	await older.press("Enter");
	await expect(
		main.getByText(/No matching runs in this window.*Older seals remain/),
	).toBeVisible();
	await expect(rows).toHaveCount(4);
	await expect(main.locator("#history-window")).toBeFocused();
	await inspect(page, "middle", "#history-window");
	await older.press("Enter");
	await expect(rows).toHaveCount(6);
	await expect(rows.nth(0)).toContainText(data.latest);
	await expect(rows.nth(4)).toContainText(data.repeat);
	await expect(rows.nth(5)).toContainText(data.oldest);
	await expect(plot.locator("circle")).toHaveCount(5);
	expect(history).toEqual([
		query,
		{ ...query, cursor: expect.any(String) },
		{ ...query, cursor: expect.any(String) },
	]);
	expect(history[1]).not.toEqual(history[2]);
	await inspect(page, "sparse", 'ol[aria-label="Sealed runs"] li:nth-child(2)');
	await inspect(
		page,
		"appended",
		'ol[aria-label="Sealed runs"] li:nth-child(5)',
	);
	const compare = list.getByRole("link", {
		name: `Compare build-21 run ${data.latest}`,
	});
	await compare.press("Enter");
	const table = main.getByRole("table", { name: "Whole-arm coverage" });
	await expect(table).toBeVisible();
	const handoff = {
		version: "comparison.v1",
		baseline,
		candidates: [{ run_id: data.latest, arm: "pilot" }],
		metric: "latency",
		view: "categories",
		limit: 6,
	};
	expect(comparisons).toEqual([handoff]);
	expect(new URL(page.url()).search).toBe("");
	const storage = await page.evaluate(() =>
		JSON.stringify([localStorage, sessionStorage, window.history.state]),
	);
	for (const value of [data.baseline, data.latest, "build-21", data.suite])
		expect(storage).not.toContain(value);
	await inspect(page, "compare", "main h2");
	await page.goBack();
	await expect(compare).toBeFocused();
	expect(details).toBe(2);
	await expect(main.getByText("Page 2", { exact: true })).toBeVisible();
	expect(history.at(-1)).toEqual(query);
	expect(history).toHaveLength(4);
	await inspect(page, "return", 'ol[aria-label="Sealed runs"]');
	await page.goForward();
	await expect(table).toBeVisible();
	expect(comparisons).toEqual([handoff, handoff]);
	await page.goBack();
	await expect(compare).toBeFocused();
	await field("Metric").selectOption("exact");
	await button("View history").press("Enter");
	await expect(rows.nth(0)).toContainText("True rate 0%");
	await expect(rows.nth(0)).toContainText("6 false");
	await expect(rows.nth(1)).toContainText("No supplied value");
	await expect(rows.nth(1)).toContainText("2 omitted");
	await expect(plot.locator("circle")).toHaveCount(2);
	await field("Metric").selectOption("queue");
	await expect(list).toHaveCount(0);
	await button("View history").press("Enter");
	await expect(list).toContainText("Coverage only");
	await expect(plot).toHaveCount(0);
	await expect(list.getByRole("link", { name: /^Compare/ })).toHaveCount(0);
	await page.goForward();
	await expect(field("Baseline run")).toHaveValue("");
	expect(comparisons).toHaveLength(2);
});

test("independent revision lookup distinguishes no match, unplanned arms, and a newer uploading retry", async ({
	page,
	request,
}) => {
	const { id } = await loginAndSelectE2eProject(page);
	const data = await seedHistory(request, id);
	await openHistory(page, data.baseline);
	const { field, main, button } = controls(page);
	const check = button("Check revision");
	await field("Suite").fill(data.suite);
	await field("Scenario").fill(data.scenario);
	await field("Revision arm").fill("pilot");
	await expect(check).toBeDisabled();
	await field("Revision build").fill("Build-21");
	await check.press("Enter");
	await expect(main.getByText(/^No match\./)).toBeVisible();
	await field("Revision arm").fill("unplanned");
	await field("Revision build").fill("build-20");
	await check.press("Enter");
	await expect(
		main.getByRole("status").filter({ hasText: "No planned trials" }),
	).toContainText("Sealed complete");
	await field("Revision arm").fill("pilot");
	await field("Revision build").fill("build-21");
	await page.route(
		(url) => url.pathname === revisionPath,
		(route) => route.abort(),
		{ times: 1 },
	);
	await check.press("Enter");
	await expect(main.getByText(/^Indeterminate/)).toBeVisible();
	await expect(main.getByText(/^No match\./)).toHaveCount(0);
	const [req] = await Promise.all([
		page.waitForRequest((req) => new URL(req.url()).pathname === revisionPath),
		button("Retry").press("Enter"),
	]);
	expect(req.postDataJSON()).toEqual({
		version: "revision-status.v1",
		suite: data.suite,
		scenario: data.scenario,
		arm: "pilot",
		build: "build-21",
	});
	expect(req.headers()["idempotency-key"]).toBeUndefined();
	const jump = main.getByRole("link", { name: `Open run ${data.uploading}` });
	await expect(jump).toBeVisible();
	await expect(field("Baseline run")).toHaveValue("");
	await expect(
		main.getByRole("status").filter({ hasText: "Uploading" }),
	).toContainText("Arm has planned trials");
	await inspect(page, "revision", "#revision-result");
	await jump.press("Enter");
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	await page.goBack();
	await expect(jump).toBeFocused();
});

test("empty and failed windows can be retried without treating history as submission status", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const data = await seedHistory(request, project.id);
	await openHistory(page, data.baseline);
	const { field, button, main } = controls(page);
	await field("Baseline run").selectOption(data.baseline);
	await field("Baseline arm").selectOption("unplanned");
	await field("Metric").selectOption("latency");
	await field("Candidate arm").fill("pilot");
	await button("View history").press("Enter");
	await expect(main.getByText(/baseline arm has planned trials/)).toBeVisible();
	await field("Candidate arm").fill("");
	await choose(page, data);
	await field("Exact build (optional)").fill("not-recorded");
	await button("View history").press("Enter");
	await expect(main.getByText(/No matching runs in this window/)).toBeVisible();
	await expect(main.getByRole("list", { name: "Sealed runs" })).toHaveCount(0);
	await inspect(page, "empty", "#history-result");
	await field("Exact build (optional)").fill("build-21");
	await button("View history").press("Enter");
	const list = main.getByRole("list", { name: "Sealed runs" });
	await expect(list.getByRole("listitem")).toHaveCount(2);
	await page.route(
		(url) => url.pathname === historyPath,
		(route) => route.abort(),
		{ times: 1 },
	);
	await button("Load older").press("Enter");
	await expect(main.getByRole("alert")).toContainText("Could not load");
	await expect(list).toContainText(data.latest);
	await inspect(page, "error", "main [role=alert]");
	await button("Retry").press("Enter");
	await expect(main.getByText(/No matching runs in this window/)).toBeVisible();
	await button("Load older").press("Enter");
	const jump = list.getByRole("link", { name: `Open run ${data.repeat}` });
	await expect(jump).toHaveAttribute(
		"href",
		`/evaluations/external/${data.repeat}`,
	);
	await jump.press("Enter");
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	await page.goBack();
	await expect(jump).toBeFocused();
	await button("Use history labels").press("Enter");
	await expect(field("Revision build")).toBeFocused();
	await expect(field("Revision build")).toHaveValue("build-21");
});

test("a fresh return to a changed seal window cannot re-arm a displaced comparison", async ({
	page,
	request,
}) => {
	const { id } = await loginAndSelectE2eProject(page);
	const data = await seedHistory(request, id);
	await openHistory(page, data.baseline);
	await choose(page, data);
	const { main, field, button } = controls(page);
	let reads = 0;
	page.on("request", (req) => {
		if (new URL(req.url()).pathname === `${externalPath}/compare`) reads++;
	});
	await button("View history").press("Enter");
	await main.getByRole("link", { name: /^Compare build/ }).press("Enter");
	await expect(
		main.getByRole("table", { name: "Whole-arm coverage" }),
	).toBeVisible();
	await seedHistory(request, id);
	await page.goBack();
	await expect(
		main.getByRole("heading", { name: "Sealed history" }),
	).toBeFocused();
	await expect(main.getByText(/No matching runs in this window/)).toBeVisible();
	await expect(main.getByRole("list", { name: "Sealed runs" })).toHaveCount(0);
	await page.goForward();
	await expect(field("Baseline run")).toHaveValue("");
	expect(reads).toBe(1);
});

for (const boundary of ["selection", "Project", "revalidation"]) {
	test(`a held real history page cannot cross ${boundary}`, async ({
		page,
		request,
	}) => {
		const project = await loginAndSelectE2eProject(page);
		const data = await seedHistory(request, project.id);
		await openHistory(page, data.baseline);
		await choose(page, data);
		const { button, field, main } = controls(page);
		let ready!: () => void, release!: () => void;
		const pending = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(
			(url) => url.pathname === historyPath,
			async (route) => {
				const response = await route.fetch();
				expect(response.status()).toBe(200);
				expect((await response.json()).points[0].run_id).toBe(data.latest);
				ready();
				await held;
				await route.fulfill({ response });
			},
			{ times: 1 },
		);
		await button("View history").press("Enter");
		await pending;
		try {
			if (boundary === "selection") await field("Candidate arm").fill("other");
			else if (boundary === "Project")
				await selectProject(page, "E2E Other Project", "e2e-other-project");
			else {
				const refreshed = page.waitForResponse(
					(r) => new URL(r.url()).pathname === "/v1/auth/session",
				);
				await page.evaluate(() => window.dispatchEvent(new Event("focus")));
				expect((await refreshed).ok()).toBe(true);
				await expect(field("Baseline run")).toHaveValue("");
			}
			await expect(
				main.getByRole("heading", { name: "Sealed history" }),
			).toHaveCount(0);
		} finally {
			release();
		}
		await page.unrouteAll({ behavior: "wait" });
		await expect(main.getByRole("list", { name: "Sealed runs" })).toHaveCount(
			0,
		);
		await expect(main.getByText("Pinned baseline")).toHaveCount(0);
	});
}

type Pair = Awaited<ReturnType<typeof seedComparison>>;
async function traceRoundTrip(
	page: Page,
	{ matched, trace_id }: Pair,
	candidate: string,
	metric: string,
) {
	const { main, button } = controls(page);
	await button("View items in orders").click();
	await button("View trials for address").click();
	await button("Attempts · latest 0 for Baseline, address, trial 1").click();
	const jump = main.getByRole("link", { name: "Open trace" });
	await jump.press("Enter");
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	const [response] = await Promise.all([
		page.waitForResponse((r) => new URL(r.url()).pathname === comparePath),
		page.goBack(),
	]);
	await expect(jump).toBeFocused();
	await expect(button("Attempt 0 · Latest")).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	expect(response.status()).toBe(200);
	expect(response.request().postDataJSON()).toEqual({
		version: "comparison.v1",
		baseline: { run_id: matched, arm: "control" },
		candidates: [{ run_id: matched, arm: candidate }],
		metric,
		view: "evidence",
		target: {
			run_id: matched,
			arm: "control",
			item_key: "address",
			trial_index: 1,
			attempt_index: 0,
		},
	});
}

async function historyAttempt(page: Page, pair: Pair) {
	const { main, field, button, side } = controls(page);
	await openHistory(page, pair.matched);
	await side("Baseline", pair.matched, "control");
	await field("Metric").selectOption("latency");
	await field("Candidate arm").fill("compact");
	await button("View history").press("Enter");
	const point = main.getByRole("link", {
		name: `Compare compact-v3 run ${pair.matched}`,
	});
	await point.press("Enter");
	await traceRoundTrip(page, pair, "compact", "latency");
	return point;
}

async function forwardToPicker(page: Page) {
	const { main, field, button } = controls(page);
	const comparisons: unknown[] = [];
	function record(req: Request) {
		if (new URL(req.url()).pathname === comparePath)
			comparisons.push(req.postDataJSON());
	}
	page.on("request", record);
	await page.goForward();
	await expect(page).toHaveURL(/\/evaluations\/external\/compare$/);
	const coverage = main.getByRole("table", { name: "Whole-arm coverage" });
	await expect(field("Candidate 1 run").or(coverage)).toBeVisible();
	expect(
		comparisons,
		"Forward must not dispatch the obsolete comparison",
	).toEqual([]);
	await expect(field("Baseline run")).toHaveValue("");
	await expect(field("Candidate 1 run")).toHaveValue("");
	await expect(field("Metric")).toHaveValue("");
	await expect(button("Compare")).toBeDisabled();
	page.off("request", record);
	expect(comparisons).toEqual([]);
}

test("editing History after a trace return prevents Forward from restoring the old attempt", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const pair = await seedComparison(request, project.id);
	const point = await historyAttempt(page, pair);
	await page.goBack();
	await expect(point).toBeFocused();
	const { field, button, side } = controls(page);
	await field("Metric").selectOption("exact");
	await expect(point).toHaveCount(0);
	await forwardToPicker(page);

	await side("Baseline", pair.matched, "control");
	await side("Candidate 1", pair.matched, "offline");
	await field("Metric").selectOption("exact");
	await button("Compare").click();
	await traceRoundTrip(page, pair, "offline", "exact");
});

async function deniedReturn(page: Page, otherId: string, baseline: string) {
	const { main, field } = controls(page);
	await page.route(
		(url) => url.pathname === historyPath,
		async (route) => {
			const url = new URL(route.request().url());
			url.searchParams.set("project_id", otherId);
			const response = await route.fetch({ url: url.href });
			expect(response.status()).toBe(404);
			await route.fulfill({ response });
		},
		{ times: 1 },
	);
	await page.goBack();
	await expect(main.getByRole("alert")).toContainText("Evidence unavailable");
	await expect(field("Baseline run")).toHaveCount(0);
	await expect(main).not.toContainText(baseline);
	await forwardToPicker(page);
	await page.goBack();
	await expect(field("Baseline run")).toHaveValue("");
	await expect(main.getByRole("list", { name: "Sealed runs" })).toHaveCount(0);
}

test("a denied return discards controls and the forward comparison", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const other = await selectProject(
		page,
		"E2E Other Project",
		"e2e-other-project",
	);
	await selectProject(page, project.name, project.slug);
	const data = await seedHistory(request, project.id);
	await openHistory(page, data.baseline);
	await choose(page, data);
	const { main, button } = controls(page);
	await button("View history").press("Enter");
	await main.getByRole("link", { name: /^Compare build/ }).press("Enter");
	await expect(
		main.getByRole("table", { name: "Whole-arm coverage" }),
	).toBeVisible();
	await deniedReturn(page, other.id, data.baseline);
});

test("Forward restores a trace return only while the History point is still available", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const other = await selectProject(
		page,
		"E2E Other Project",
		"e2e-other-project",
	);
	await selectProject(page, project.name, project.slug);
	const pair = await seedComparison(request, project.id);
	const point = await historyAttempt(page, pair);
	await page.goBack();
	await expect(point).toBeFocused();
	await page.goForward();
	await expect(page.getByRole("link", { name: "Open trace" })).toBeFocused();
	await deniedReturn(page, other.id, pair.matched);
});
