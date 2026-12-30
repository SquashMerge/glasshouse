import { expect, test, type Page } from "@playwright/test";
import type { Comparison } from "../../src/lib/external-comparison";
import { controls, seedComparison } from "../fixtures/external-comparison";
import {
	seedExternalResults,
	externalPath,
} from "../fixtures/external-results";
import { loginAndSelectE2eProject, selectProject } from "./project-fixture";

test("sealed detail leads to explicit comparison, never the newest arm", async ({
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
	const { partial, oldest } = await seedExternalResults(
		request,
		project.id,
		other.id,
	);
	const main = page.getByRole("main");
	const compare = main.getByRole("link", { name: "Compare", exact: true });
	const requests: string[] = [];
	page.on("request", (req) => {
		const path = new URL(req.url()).pathname;
		if (path.startsWith(externalPath)) requests.push(path);
	});
	await page.goto(`/evaluations/external/${oldest}`);
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	await expect(compare).toHaveCount(0);
	await page.goto(`/evaluations/external/${partial}`);
	await expect(main.getByRole("heading", { name: "Coverage" })).toBeVisible();
	await expect(compare).toBeVisible();
	requests.length = 0;
	await compare.press("Enter");
	await expect(
		main.getByRole("heading", { name: "Compare external runs" }),
	).toBeVisible();
	await expect(main.getByLabel("Baseline arm")).toHaveValue("");
	await expect(
		main.getByRole("button", { name: "Compare", exact: true }),
	).toBeDisabled();
	await expect(
		main.getByLabel("Baseline run").locator(`option[value="${partial}"]`),
	).toHaveCount(1);
	expect(requests).toEqual([externalPath]);
});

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
}
const comparePath = `${externalPath}/compare`;

test("picker identifies runs and explains the next step on mobile", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const { matched, partial } = await seedComparison(request, project.id);
	await page.setViewportSize({ width: 320, height: 812 });
	const { main, field, button, side } = controls(page);
	await page.goto("/evaluations/external/compare");
	const runs = field("Baseline run");
	for (const id of [matched, partial]) {
		const option = runs.locator(`option[value="${id}"]`);
		await expect(option).toContainText(/finch · r14 · .* UTC/);
		await expect(option).toContainText(id);
	}
	const next = main.getByRole("status").filter({ hasText: "To compare" });
	await expect(next).toContainText("Choose a baseline run and arm");
	await side("Baseline", matched, "control");
	await expect(next).toContainText("Choose a run and arm for Candidate 1");
	await side("Candidate 1", matched, "compact");
	await expect(next).toContainText("Choose a metric");
	await field("Metric").selectOption("exact");
	await expect(next).toBeHidden();
	await expect(button("Compare")).toBeEnabled();
	await fits(page);
});

test("categorical scores cannot look like failed trials", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const { matched, partial } = await seedComparison(request, project.id);
	const { main, field, button, side } = controls(page);
	await page.goto("/evaluations/external/compare");
	await side("Baseline", matched, "control");
	await side("Candidate 1", partial, "pilot");
	await field("Metric").selectOption("queue");
	await button("Compare").press("Enter");
	await button("View items in orders").press("Enter");
	await button("View trials for address").press("Enter");
	const row = main
		.getByRole("row")
		.filter({ has: page.getByText("Trial 4", { exact: true }) });
	const cells = row.getByRole("cell");
	await expect(
		cells.nth(0).getByText("Measured · Failed", { exact: true }),
	).toBeVisible();
	await expect(cells.nth(1).getByText("Failed", { exact: true })).toBeVisible();
	const attempt = button(
		"Attempts · latest 0 for Candidate 1, address, trial 4",
	);
	await attempt.press("Enter");
	await expect(main.getByText("No trace available")).toBeVisible();
});

test("ordered cross-page comparison retains counterpart cells, exact attempts and Back focus", async ({
	page,
	request,
}) => {
	test.setTimeout(60000);
	const project = await loginAndSelectE2eProject(page);
	const { matched, partial, shifted, trace_id, root, observation_id } =
		await seedComparison(request, project.id);
	const { main, field, button, side } = controls(page);
	const reads: string[] = [],
		unexpected: string[] = [];
	const queries: {
		view: string;
		cursor?: string;
		target?: { attempt_index: number };
		candidates: { arm: string }[];
	}[] = [];
	page.on("request", (req) => {
		const url = new URL(req.url());
		if (!url.pathname.startsWith("/v1/")) return;
		if (req.method() !== "GET" && url.pathname !== comparePath)
			unexpected.push(url.pathname);
		if (
			/^\/v1\/(evaluations|datasets|experiments|evaluation-runs)(\/|$)/.test(
				url.pathname,
			) &&
			new URL(page.url()).pathname.startsWith("/evaluations/external")
		)
			unexpected.push(url.pathname);
		if (!url.pathname.startsWith(externalPath)) return;
		if (url.searchParams.get("project_id") !== project.id)
			unexpected.push("project");
		if (url.pathname === comparePath) queries.push(req.postDataJSON());
		else reads.push(url.pathname);
	});
	await page.goto("/evaluations/external");
	await expect(
		main.locator(`a[href="/evaluations/external/${matched}"]`),
	).toBeVisible();
	await main.getByRole("link", { name: "Compare", exact: true }).press("Enter");
	await field("Baseline run").focus();
	await page.keyboard.press("ArrowDown");
	await expect(field("Baseline run")).toHaveValue(matched);
	await page.keyboard.press("Tab");
	await expect(field("Baseline arm")).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(field("Baseline arm")).toHaveValue("control");
	await side("Candidate 1", matched, "compact");
	await button("Add candidate").press("Enter");
	await side("Candidate 2", partial, "pilot");
	await field("Metric").selectOption("exact");
	await button("Next runs").press("Enter");
	await button("Add candidate").click();
	await side("Candidate 3", shifted, "rerouted");
	await expect(field("Candidate 1 arm")).toHaveValue("compact");
	await expect(field("Metric")).toHaveValue("exact");
	expect(queries).toHaveLength(0);
	expect(reads).toEqual([
		externalPath,
		externalPath,
		`${externalPath}/${matched}`,
		externalPath,
	]);
	await button("Compare").press("Enter");
	await expect(main.getByText(/percentage points/)).toHaveCount(1);
	expect(queries).toHaveLength(1);
	expect(queries[0]!.candidates.map((s) => s.arm)).toEqual([
		"compact",
		"pilot",
		"rerouted",
	]);
	await expect(main.getByText("No paired delta", { exact: true })).toHaveCount(
		2,
	);
	await expect(main.getByText(/incompatible/i).first()).toBeVisible();
	const coverage = main.getByRole("table", { name: "Whole-arm coverage" });
	const stable = await coverage.innerText();
	await button("Next categories").click();
	await expect(button("View items in warehouse")).toBeVisible();
	await button("Previous categories").click();
	await button("View items in orders").click();
	await button("Next items").click();
	await expect(
		button("View trials for replacement-with-an-extended-reference-label"),
	).toBeVisible();
	await button("Previous items").click();
	await expect(
		main.getByRole("row").filter({ hasText: "lookup" }),
	).toContainText("Unplanned");
	await button("View trials for address").click();
	await button("Next trials").click();
	await expect(
		button("Attempts · latest 0 for Baseline, address, trial 6"),
	).toBeVisible();
	await button("Previous trials").click();
	const trials = main.getByRole("table", { name: "Trials" });
	await expect(trials).toContainText("dispatch");
	expect(await coverage.innerText()).toBe(stable);
	for (const width of [1024, 375, 320]) {
		await page.setViewportSize({ width, height: 812 });
		await fits(page);
	}
	await expect(
		main.getByRole("region", { name: "Comparison rows" }),
	).toBeVisible();
	for (const text of [
		"false",
		"Missing",
		"Unavailable",
		"Excluded",
		"Failed",
		"Metric omitted",
	])
		await expect(trials).toContainText(text);
	await expect(
		button("Attempts · latest 0 for Candidate 3, address, trial 0"),
	).toBeVisible();
	await button("Attempts · latest 3 for Baseline, address, trial 0").press(
		"Enter",
	);
	await button("Attempt 0 · Earlier").click();
	await expect(main.getByText("No trace available")).toBeVisible();
	await fits(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	expect(queries.at(-1)?.target?.attempt_index).toBe(0);
	await button("Attempt 3 · Latest").press("Enter");
	const jump = main.getByRole("link", { name: "Open Observation" });
	await expect(jump).toBeVisible();
	expect(queries.at(-1)?.target?.attempt_index).toBe(3);
	const comparisonUrl = page.url();
	expect(new URL(comparisonUrl).search).toBe("");
	await jump.press("Enter");
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	const inspector = page.getByTestId("observation-detail");
	await expect(inspector).not.toHaveAttribute(
		"data-observation-id",
		observation_id,
	);
	const load = button("Load remaining observations");
	await expect(load).toBeVisible();
	for (let i = 0; i < 3 && (await load.isVisible()); i++) {
		const response = page.waitForResponse(
			(r) => new URL(r.url()).pathname === `/v1/traces/${trace_id}`,
		);
		await load.click();
		const res = await response;
		expect(res.ok()).toBe(true);
		expect(new URL(res.url()).searchParams.get("project_id")).toBe(project.id);
		if (!(await res.json()).next_cursor) break;
		await expect(load).toBeEnabled();
	}
	await expect(inspector).toHaveAttribute(
		"data-observation-id",
		observation_id,
	);
	await main
		.getByRole("treeitem", { level: 1 })
		.getByText("synthetic-dispatch", { exact: true })
		.click();
	await expect(inspector).toHaveAttribute("data-observation-id", root);
	await page.goBack();
	await expect(page).toHaveURL(comparisonUrl);
	await expect(jump).toBeFocused();
	const beforeReturn = queries.length;
	await page.goForward();
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	await page.goBack();
	await expect(jump).toBeFocused();
	expect(queries).toHaveLength(beforeReturn + 1);
	expect(queries.at(-1)?.target?.attempt_index).toBe(3);
	await page.goForward();
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	let releaseRead = () => {};
	const heldRead = new Promise<void>((resolve) => {
		releaseRead = resolve;
	});
	await page.route(
		(url) => url.pathname === comparePath,
		async (route) => {
			const response = await route.fetch();
			const json: Comparison = await response.json();
			expect(
				json.evidence?.trial.attempts.find((a) => a.attempt_index === 3)?.trace
					?.trace_id,
			).toBe(trace_id);
			// Simulate the live reference expiring before the return is rendered.
			for (const attempt of json.evidence!.trial.attempts) attempt.trace = null;
			await heldRead;
			await route.fulfill({ response, json });
		},
		{ times: 1 },
	);
	try {
		await page.goBack();
		await expect(main.getByText("Loading attempts…")).toBeVisible();
		await expect(jump).toHaveCount(0);
	} finally {
		releaseRead();
	}
	await expect(main.getByText("No trace available")).toBeVisible();
	await expect(jump).toHaveCount(0);
	expect(queries).toHaveLength(beforeReturn + 2);
	expect(queries.at(-1)?.target?.attempt_index).toBe(3);
	expect(
		await page.evaluate(() => JSON.stringify(history.state)),
	).not.toContain(trace_id);
	await button("Trials").click();
	await button("Attempts · latest 0 for Candidate 1, address, trial 0").click();
	await expect(main.getByText("No trace available")).toBeVisible();
	await expect(jump).toHaveCount(0);
	await button("Edit selection").click();
	await expect(field("Candidate 3 arm")).toHaveValue("rerouted");
	await field("Metric").selectOption("latency");
	await button("Compare").click();
	await expect(main).toContainText("Available-sample median ratio");
	await expect(main).toContainText("−18 ms");
	await expect(main.getByText(/Available-sample median ratio/)).toHaveCount(1);
	await button("View items in orders").click();
	await button("View trials for address").click();
	await expect(
		main
			.getByRole("table", { name: "Trials" })
			.getByText("0 ms", { exact: true }),
	).toHaveCount(4);
	await button("Attempts · latest 0 for Baseline, address, trial 1").click();
	const trace = main.getByRole("link", { name: "Open trace" });
	await expect(trace).toHaveAttribute(
		"href",
		`/observability/traces/${trace_id}`,
	);
	const beforeTrace = queries.length;
	await trace.press("Enter");
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	await page.goBack();
	await expect(trace).toBeFocused();
	expect(queries.slice(beforeTrace)).toEqual([queries[beforeTrace - 1]]);
	for (const view of ["categories", "items", "trials"])
		expect(queries.some((q) => q.view === view && q.cursor)).toBe(true);
	expect(unexpected).toEqual([]);
});

test("retry restores keyboard focus, supports four candidates and keeps unordered metrics descriptive", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const { matched, partial, shifted } = await seedComparison(
		request,
		project.id,
	);
	const { field, button, main, side } = controls(page);
	await page.goto("/evaluations/external/compare");
	await side("Baseline", matched, "control");
	await side("Candidate 1", matched, "offline");
	await field("Metric").selectOption("queue");
	await button("Add candidate").press("Enter");
	await expect(field("Candidate 2 run")).toBeFocused();
	await side("Candidate 2", matched, "compact");
	await button("Add candidate").click();
	await side("Candidate 3", partial, "pilot");
	await button("Next runs").click();
	await button("Add candidate").click();
	await side("Candidate 4", shifted, "rerouted");
	await expect(button("Add candidate")).toBeDisabled();
	await page.route(
		(url) => url.pathname === comparePath,
		(route) => route.abort(),
		{ times: 1 },
	);
	await button("Compare").press("Enter");
	await expect(main.getByRole("alert")).toHaveText(
		"Could not load external results.",
	);
	await button("Retry").press("Enter");
	await expect(main.getByText("No paired delta", { exact: true })).toHaveCount(
		4,
	);
	await expect(
		main.getByRole("table", { name: "Whole-arm coverage" }),
	).toContainText("care:");
	await expect(main).not.toContainText(
		/median ratio|percentage points|improved|regressed/,
	);
	await button("Edit selection").click();
	await expect(field("Baseline run")).toBeFocused();
	await expect(main.getByRole("table")).toHaveCount(0);
	await button("Remove Candidate 2").press("Enter");
	await expect(field("Candidate 2 run")).toBeFocused();
	await expect(field("Candidate 2 arm")).toHaveValue("pilot");
});

test("editing an unavailable comparison waits for a fresh scoped run list", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const { matched } = await seedComparison(request, project.id);
	const { field, button, main, side } = controls(page);
	await page.goto("/evaluations/external/compare");
	await side("Baseline", matched, "control");
	await side("Candidate 1", matched, "offline");
	await field("Metric").selectOption("exact");
	await page.route(
		(url) => url.pathname === comparePath,
		(route) => route.fulfill({ status: 403, json: {} }),
		{ times: 1 },
	);
	await button("Compare").press("Enter");
	await expect(main.getByRole("alert")).toHaveText(
		"Evidence unavailable in this project.",
	);

	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const list = (url: URL) =>
		url.pathname === externalPath &&
		url.searchParams.get("project_id") === project.id;
	await page.route(
		list,
		async (route) => {
			await held;
			await route.continue();
		},
		{ times: 1 },
	);
	try {
		const [fresh] = await Promise.all([
			page.waitForRequest(
				(req) => req.method() === "GET" && list(new URL(req.url())),
			),
			button("Edit selection").press("Enter"),
			expect(main.getByText("Loading external runs…")).toBeVisible(),
		]);
		await expect(field("Baseline run")).toHaveCount(0);
		expect(new URL(fresh.url()).searchParams.has("cursor")).toBe(false);
	} finally {
		release();
	}
	await expect(field("Baseline run")).toBeFocused();
	await expect(field("Baseline run")).toHaveValue("");
	await expect(field("Candidate 1 run")).toHaveValue("");
	await expect(button("Compare")).toBeDisabled();
	await side("Baseline", matched, "control");
});

test("a denied telemetry return does not restore its old selection on another Back", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const { matched, trace_id } = await seedComparison(request, project.id);
	const { field, button, main, side } = controls(page);
	await page.goto("/evaluations/external/compare");
	await side("Baseline", matched, "control");
	await side("Candidate 1", matched, "offline");
	await field("Metric").selectOption("exact");
	await button("Compare").press("Enter");
	await button("View items in orders").click();
	await button("View trials for address").click();
	await button("Attempts · latest 3 for Baseline, address, trial 0").click();
	await main.getByRole("link", { name: "Open Observation" }).press("Enter");
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	await page.route(
		(url) => url.pathname === comparePath,
		(route) => route.fulfill({ status: 404, json: {} }),
		{ times: 1 },
	);
	await page.goBack();
	await expect(main.getByRole("alert")).toHaveText(
		"Evidence unavailable in this project.",
	);
	await expect(button("Retry")).toBeEnabled();
	await page.goForward();
	await expect(page.getByTestId("trace-header")).toContainText(trace_id);
	const restoredComparisons: string[] = [];
	page.on("request", (req) => {
		if (new URL(req.url()).pathname === comparePath)
			restoredComparisons.push(req.method());
	});
	await page.goBack();
	await expect(field("Baseline run")).toHaveValue("");
	await expect(button("Compare")).toBeDisabled();
	await expect(button("Edit selection")).toHaveCount(0);
	expect(restoredComparisons).toEqual([]);
});

test("trace-free arms show the available ratio without turning an omitted score into a delta", async ({
	page,
	request,
}) => {
	const project = await loginAndSelectE2eProject(page);
	const { matched } = await seedComparison(request, project.id);
	const { field, button, main, side } = controls(page);
	await page.goto("/evaluations/external/compare");
	await side("Baseline", matched, "compact");
	await side("Candidate 1", matched, "offline");
	await field("Metric").selectOption("latency");
	await button("Compare").press("Enter");
	const changes = main.getByRole("region", { name: "Matched changes" });
	await expect(changes).toContainText("Available-sample median ratio");
	await expect(changes).toContainText("No paired delta");
	await expect(changes).toContainText("Omitted scores");
	await expect(main).not.toContainText(/improved|regressed/);
	await button("View items in orders").click();
	await button("View trials for address").click();
	await expect(main.getByText("Metric omitted")).toBeVisible();
	await button("Attempts · latest 0 for Candidate 1, address, trial 0").click();
	await expect(main.getByText("No trace available")).toBeVisible();
	await expect(main.locator('a[href*="/observability/"]')).toHaveCount(0);
	await expect(main.getByText("0 ms", { exact: true })).toBeVisible();
	await expect(main).toContainText(`Run ${matched} · Arm offline`);
});

for (const boundary of ["Project", "suspension"]) {
	test(`a delayed comparison cannot cross ${boundary}`, async ({
		page,
		request,
	}) => {
		const project = await loginAndSelectE2eProject(page);
		const { matched } = await seedComparison(request, project.id);
		const { field, button, main, side } = controls(page);
		await page.goto("/evaluations/external/compare");
		await side("Baseline", matched, "control");
		await side("Candidate 1", matched, "offline");
		await field("Metric").selectOption("exact");
		await page.setViewportSize({ width: 320, height: 812 });
		await fits(page);
		await page.setViewportSize({ width: 1440, height: 900 });
		let ready!: () => void, release!: () => void;
		const pending = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let count = 0;
		await page.route(
			(url) => url.pathname === comparePath,
			async (route) => {
				count++;
				const response = await route.fetch();
				expect(response.ok()).toBe(true);
				ready();
				await hold;
				await route.fulfill({ response });
			},
		);
		await button("Compare").click();
		await pending;
		try {
			if (boundary === "Project") {
				await selectProject(page, "E2E Other Project", "e2e-other-project");
				await expect(main.getByText("No external runs yet")).toBeVisible();
			} else {
				const session = page.waitForResponse(
					(r) => new URL(r.url()).pathname === "/v1/auth/session",
				);
				await page.evaluate(() => window.dispatchEvent(new Event("focus")));
				expect((await session).ok()).toBe(true);
				await expect(field("Baseline run")).toHaveValue("");
			}
		} finally {
			release();
		}
		await page.unrouteAll({ behavior: "wait" });
		expect(count).toBe(1);
		await expect(main).not.toContainText("both supplied");
		await expect(main).not.toContainText("percentage points");
		await page.setViewportSize({ width: 320, height: 812 });
		await fits(page);
	});
}
