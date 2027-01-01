import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { controls } from "../fixtures/external-comparison";
import { externalPath } from "../fixtures/external-results";
import {
	API_BASE,
	apiJson,
	authorization,
	loginAndSelectE2eProject,
} from "./project-fixture";

const longMetric = "observability-latency";
const definitions = [
	{ name: "pass-rate", type: "boolean" },
	{ name: "cost", type: "numeric", unit: "USD" },
	{ name: "wall-time", type: "numeric", unit: "s" },
	{ name: "tool-calls", type: "numeric", unit: "calls" },
	{ name: longMetric, type: "numeric", unit: "ms" },
	{
		name: "queue",
		type: "categorical",
		allowed_values: ["standard", "priority"],
	},
];

async function seed(request: APIRequestContext, project: string) {
	async function post(path: string, data: unknown, status = 201) {
		const response = await request.post(
			`${API_BASE}${externalPath}${path}?project_id=${project}`,
			{
				headers: {
					authorization: authorization(),
					"Idempotency-Key": randomUUID(),
				},
				data,
			},
		);
		return (
			await apiJson<{ run: { id: string; state: string } }>(response, status)
		).run;
	}
	const items = Array.from({ length: 6 }, (_, i) => ({
		item_key: `case-${i + 1}`,
		category: "synthetic",
	}));
	const arms = [
		{ arm: "control", build: "build-24" },
		{ arm: "candidate", build: "build-26" },
	];
	const cells = arms.flatMap(({ arm }) =>
		items.map(({ item_key }) => ({ item_key, trial_index: 0, arm })),
	);
	const { id } = await post("", {
		manifest: {
			version: "external.v1",
			runner: "synthetic-benchmark",
			scorer: "sample-scorer",
			host: "fixture-lab",
			model: "finch",
			options: "fixed",
			corpus: "six-synthetic-cases",
			revision: "r1",
			protocol: "one-turn",
			arms,
			definitions,
			items,
			comparison: {
				version: "paired.v1",
				suite: "synthetic-benchmark",
				scenario: "two-arm-comparison",
				runner_revision: "v1",
				scorer_revision: "v1",
				corpus_revision: "v1",
				treatment: "arm_build",
				pairing: "item_trial",
				denominator: "supplied_measured_trials",
				metrics: definitions.map(({ name, type }) => ({
					name,
					version: "v1",
					role: name === "cost" ? "cost" : "quality",
					direction:
						type === "boolean"
							? "higher"
							: type === "numeric"
								? "lower"
								: "unordered",
					aggregation:
						type === "boolean"
							? "rate"
							: type === "numeric"
								? "median"
								: "frequencies",
				})),
			},
		},
		cells,
	});
	await post(`/${id}/attempts/batch`, {
		attempts: cells.map((cell, index) => {
			const i = index % items.length;
			const isControl = cell.arm === "control";
			const values = [
				i < (isControl ? 4 : 5),
				(isControl
					? [0.2, 0.3, 0.4, 1, 1.1, 1.2]
					: [1.3, 0.29, 0.39, 0.99, 1.09, 1.19])[i],
				20 + i - (isControl ? 0 : 4),
				5 + i - (isControl ? 0 : i % 3),
				1300 + i * 50,
				i < (isControl ? 4 : 2) ? "standard" : "priority",
			];
			return {
				...cell,
				attempt_index: 0,
				outcome: "measured",
				scores: definitions.flatMap(({ name, type, unit }, j) =>
					name === longMetric && !isControl && i === 0
						? []
						: [{ name, type, unit, value: values[j] }],
				),
			};
		}),
	});
	expect((await post(`/${id}/seal`, { mode: "complete" }, 200)).state).toBe(
		"sealed_complete",
	);
	return id;
}

test("compares all declared metrics and drills into the paired cost result", async ({
	page,
	request,
}, info) => {
	const project = await loginAndSelectE2eProject(page);
	const id = await seed(request, project.id);
	const { main, field, button, side } = controls(page);
	const queries: { view: string; metric?: string }[] = [];
	page.on("request", (req) => {
		const url = new URL(req.url());
		if (url.pathname !== `${externalPath}/compare`) return;
		expect(url.searchParams.get("project_id")).toBe(project.id);
		queries.push(req.postDataJSON());
	});
	await page.setViewportSize({ width: 1440, height: 1200 });
	await page.goto("/evaluations/external");
	await main.getByRole("link", { name: "Compare", exact: true }).press("Enter");
	await side("Baseline", id, "control");
	await side("Candidate 1", id, "candidate");
	await expect(field("Metric")).toHaveValue("");
	await expect(button("Compare all metrics")).toBeEnabled();
	const seals = main.getByText("Sealed complete", { exact: true });
	await expect(seals).toHaveCount(2);
	for (const width of [1440, 1024, 375, 320]) {
		await page.setViewportSize({ width, height: 1100 });
		await expect
			.poll(() => main.evaluate((el) => el.scrollWidth - el.clientWidth))
			.toBe(0);
		for (const badge of await seals.all()) {
			const { singleLine, fits } = await badge.evaluate((el) => {
				const text = Array.from(el.childNodes).find(
					(node) =>
						node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
				)!;
				const range = document.createRange();
				range.setStart(text, text.textContent!.search(/\S/));
				range.setEnd(text, text.textContent!.trimEnd().length);
				const box = el.getBoundingClientRect();
				const lines = Array.from(range.getClientRects());
				return {
					singleLine: lines.length === 1,
					fits: lines.every(
						(line) => line.left >= box.left - 1 && line.right <= box.right + 1,
					),
				};
			});
			expect
				.soft(singleLine && fits, `seal badge fits on one line at ${width}px`)
				.toBe(true);
		}
		if (width === 375 && process.env.E2E_CAPTURE_EXTERNAL_COMPARE === "1") {
			await main
				.getByRole("heading", { name: "Select arms" })
				.evaluate((el) => el.scrollIntoView({ block: "start" }));
			await page.screenshot({
				path: info.outputPath("compare-picker-phone.png"),
				scale: "css",
				animations: "disabled",
			});
		}
	}
	await page.setViewportSize({ width: 1440, height: 1200 });
	if (process.env.E2E_CAPTURE_EXTERNAL_COMPARE === "1")
		await page.screenshot({
			path: info.outputPath("compare-picker.png"),
			scale: "css",
			animations: "disabled",
		});
	await button("Compare all metrics").press("Enter");
	const heading = main.getByRole("heading", { name: "All metrics overview" });
	await expect(heading).toBeFocused();
	const table = main.getByRole("table", { name: "Metrics comparison" });
	await expect(table.getByRole("row")).toHaveCount(definitions.length + 1);
	const row = (name: string) =>
		table.getByRole("row").filter({
			has: page.getByRole("button", {
				name: `View details for ${name}`,
				exact: true,
			}),
		});
	const cost = row("cost");
	await expect(cost).toContainText("Median 0.7 USD");
	await expect(cost).toContainText("Median 1.04 USD");
	await expect(cost).toContainText("−0.01 USD");
	await expect(cost).toContainText(
		"6 pairs. Small sample; interpret cautiously.",
	);
	await expect(cost).toContainText("5 improved · 1 regressed");
	await expect(row("pass-rate")).toContainText("+16.667 percentage points");
	await expect(row(longMetric)).toContainText("Omitted scores");
	await expect(row(longMetric)).not.toContainText("regressed");
	await expect(row("queue")).toContainText("Unordered metric");
	expect(queries.map(({ view, metric }) => ({ view, metric }))).toEqual([
		{ view: "overview", metric: undefined },
	]);
	if (process.env.E2E_CAPTURE_EXTERNAL_COMPARE === "1")
		await page.screenshot({
			path: info.outputPath("all-metrics-desktop.png"),
			scale: "css",
			animations: "disabled",
		});
	const phoneActionWidths: number[] = [];
	for (const width of [1440, 1120, 1106, 1090, 1024, 375, 346, 345, 320]) {
		await page.setViewportSize({ width, height: 812 });
		await expect
			.poll(() => main.evaluate((el) => el.scrollWidth - el.clientWidth))
			.toBe(0);
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
		).toBe(0);
		for (const metric of ["pass-rate", "wall-time", "tool-calls"]) {
			const lines = await row(metric)
				.getByText(metric, { exact: true })
				.evaluate((el) => {
					const range = document.createRange();
					range.selectNodeContents(el);
					return new Set(Array.from(range.getClientRects(), (rect) => rect.y))
						.size;
				});
			expect.soft(lines, `${metric} fits on one line at ${width}px`).toBe(1);
		}
		// Read both rectangles in the same frame; resize can move the scroll anchor.
		const { title, action } = await cost
			.getByText("cost", { exact: true })
			.evaluate((el) => ({
				title: el.getBoundingClientRect().toJSON(),
				action: el
					.closest("th")!
					.querySelector("button")!
					.getBoundingClientRect()
					.toJSON(),
			}));
		expect
			.soft(action!.x, `details is to the right of the name at ${width}px`)
			.toBeGreaterThanOrEqual(title!.x + title!.width);
		expect
			.soft(
				Math.abs(action!.y + action!.height / 2 - title!.y - title!.height / 2),
				`details and the metric share a header at ${width}px`,
			)
			.toBeLessThanOrEqual(2);
		if (width <= 375) {
			expect.soft(action!.height).toBeGreaterThanOrEqual(44);
			expect.soft(action!.width).toBeGreaterThanOrEqual(44);
			phoneActionWidths.push(action.width);
			const inlinePadding = await button("View details for cost").evaluate(
				(el) => {
					const style = getComputedStyle(el);
					return (
						Number.parseFloat(style.paddingInlineStart) +
						Number.parseFloat(style.paddingInlineEnd)
					);
				},
			);
			expect
				.soft(
					inlinePadding,
					`phone action padding leaves room for the label at ${width}px`,
				)
				.toBeLessThanOrEqual(16);
		}
		if (width === 345 || width === 346) {
			const wordLines = await row(longMetric)
				.getByText(longMetric, { exact: true })
				.evaluate((el) => {
					const text = el.firstChild!;
					const range = document.createRange();
					range.setStart(text, 0);
					range.setEnd(text, text.textContent!.indexOf("-"));
					return range.getClientRects().length;
				});
			expect
				.soft(wordLines, `long label breaks at the hyphen at ${width}px`)
				.toBe(1);
		}
		if (width === 1106 && process.env.E2E_CAPTURE_EXTERNAL_COMPARE === "1") {
			await page.setViewportSize({ width, height: 1240 });
			await heading.evaluate((el) => el.scrollIntoView({ block: "nearest" }));
			await expect(table).toBeInViewport({ ratio: 1 });
			await page.screenshot({
				path: info.outputPath("all-metrics-compact-desktop.png"),
				scale: "css",
				animations: "disabled",
			});
		}
	}
	// Widening a phone viewport must not give the row label less room.
	expect(
		Math.max(...phoneActionWidths) - Math.min(...phoneActionWidths),
		"the detail action reserves consistent space in the phone layout",
	).toBeLessThanOrEqual(1);
	await button("View details for queue").scrollIntoViewIfNeeded();
	await expect(button("View details for queue")).toBeInViewport();
	await cost.scrollIntoViewIfNeeded();
	if (process.env.E2E_CAPTURE_EXTERNAL_COMPARE === "1") {
		await page.setViewportSize({ width: 375, height: 860 });
		await table.evaluate((element) =>
			element.scrollIntoView({ block: "start" }),
		);
		await page.screenshot({
			path: info.outputPath("all-metrics-phone.png"),
			scale: "css",
			animations: "disabled",
		});
	}
	await button("View details for pass-rate").focus();
	await page.keyboard.press("Tab");
	await expect(button("View details for cost")).toBeFocused();
	await page.keyboard.press("Enter");
	const matched = main.getByRole("region", { name: "Matched changes" });
	await expect(matched).toContainText("−0.01 USD");
	await expect(matched).toContainText("Median of trial differences · 6 pairs");
	await expect(matched).toContainText("5 improved · 1 regressed");
	await expect(
		main.getByRole("heading", { name: "Whole-arm coverage · cost" }),
	).toBeFocused();
	expect(queries[1]).toMatchObject({ view: "categories", metric: "cost" });
	if (process.env.E2E_CAPTURE_EXTERNAL_COMPARE === "1") {
		await page.setViewportSize({ width: 1440, height: 1000 });
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.screenshot({
			path: info.outputPath("paired-cost-detail.png"),
			scale: "css",
			animations: "disabled",
		});
	}
	await button("Back to all metrics").press("Enter");
	await expect(cost).toContainText("−0.01 USD");
	await expect(heading).toBeFocused();
	await button("Edit selection").press("Enter");
	await expect(field("Baseline run")).toHaveValue(id);
	await expect(field("Candidate 1 arm")).toHaveValue("candidate");
});
