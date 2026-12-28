import {
	expect,
	test,
	type Locator,
	type Page,
	type Route,
} from "@playwright/test";
import {
	buildFeedbackTracePayload,
	buildTracePayload,
	hex,
} from "../fixtures/otlp-traces";
import type { ApiScore } from "../../src/lib/api";
import { fillLocalPassword, LOCAL_USER } from "./local-auth";

test.use({ hasTouch: true });

async function expectStableFocus(target: Locator) {
	await expect(target).toBeFocused();
	// Include the deferred dialog cleanup and the next paint, not just the click.
	await target.evaluate(
		() =>
			new Promise<void>((resolve) =>
				setTimeout(() => requestAnimationFrame(() => resolve()), 0),
			),
	);
	await expect(target).toBeFocused();
	await expect(target).toBeInViewport({ ratio: 1 });
}

async function expectFits(element: Locator, width: number) {
	const overflow = await element.evaluate((node) => {
		const rect = node.getBoundingClientRect();
		return Math.max(
			node.scrollWidth - node.clientWidth,
			rect.right - window.innerWidth,
			-rect.left,
			document.documentElement.scrollWidth - window.innerWidth,
		);
	});
	expect(overflow, `No horizontal overflow at ${width}px`).toBeLessThanOrEqual(
		0,
	);
}

async function expectFirstBar(page: Page, width: number) {
	const bar = page.getByTestId("waterfall-bar").first();
	await expect(bar).toBeInViewport({ ratio: 1 });
	const geometry = await bar.evaluate((button) => {
		const box = button.getBoundingClientRect();
		const tree = button.closest('[role="tree"]')!;
		const center = document.elementFromPoint(
			box.left + box.width / 2,
			box.top + box.height / 2,
		);
		return {
			bottom: box.bottom,
			viewport: window.innerHeight,
			width: box.width,
			height: box.height,
			overflow: tree.scrollWidth - tree.clientWidth,
			hit: center === button,
		};
	});
	expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewport);
	expect(geometry.height).toBeGreaterThanOrEqual(16);
	expect(geometry.width).toBeGreaterThan(100);
	expect(geometry.overflow).toBe(0);
	expect(geometry.hit, `First bar is actionable at ${width}px`).toBe(true);
}

async function login(page: Page) {
	await page.goto("/login");
	await page.getByLabel(/Username/i).fill(LOCAL_USER);
	await fillLocalPassword(page);
	await page.getByRole("button", { name: /Sign in/i }).click();
	await page.waitForURL((url) => url.pathname === "/");
	const selector = page.getByTestId("project-selector");
	await selector.selectOption({ label: "E2E Project" });
	const projectId = await selector.inputValue();
	const session = await page.request.get("/v1/auth/session");
	expect(session.status()).toBe(200);
	const headers = { "x-glasshouse-csrf": (await session.json()).csrf_token };
	async function record(
		id: string,
		score: Pick<ApiScore, "name" | "target" | "value">,
	) {
		const write = await page.request.post("/v1/scores", {
			headers: {
				...headers,
				"Idempotency-Key": `${score.target.trace_id}.${score.name}`,
			},
			data: {
				project_id: id,
				...score,
				evaluator: { name: "support-checks", version: "v1" },
			},
		});
		expect(write.status()).toBe(201);
		const saved = await write.json();
		expect(saved).toMatchObject({ ...score, source: "api" });
		const read = await page.request.get(
			`/v1/scores/${saved.id}?project_id=${id}`,
		);
		expect(read.status()).toBe(200);
		expect(await read.json()).toEqual(saved);
		return saved as ApiScore;
	}
	async function holdRead(
		traceId: string,
		action: () => Promise<void>,
		observationId: string | null = null,
	) {
		const held = Promise.withResolvers<Route>();
		await page.route(
			(url) =>
				url.pathname === "/v1/scores" &&
				url.searchParams.get("project_id") === projectId &&
				url.searchParams.get("trace_id") === traceId &&
				url.searchParams.get("limit") === "5" &&
				url.searchParams.get("observation_id") === observationId &&
				!url.searchParams.has("cursor"),
			(route, request) => {
				if (request.method() !== "GET") return route.continue();
				held.resolve(route);
			},
			{ times: 1 },
		);
		await action();
		return held.promise;
	}
	return { projectId, headers, record, holdRead };
}

test("discovers exact targets in Waterfall and Tree without opening all external scores", async ({
	page,
}) => {
	const { projectId, headers, record } = await login(page);
	const traceId = hex(16);
	const data = buildTracePayload(
		projectId,
		traceId,
		hex(8),
		4,
		"Refund request",
	);
	const spans = data.resourceSpans[0]!.scopeSpans[0]!.spans;
	spans[1]!.name = "refund-policy";
	spans[2]!.name = "order-lookup";
	spans[3]!.name = "compose-reply";
	const ingest = await page.request.post("/v1/traces", {
		headers: { ...headers, "x-glasshouse-project-id": projectId },
		data,
	});
	expect(ingest.status()).toBe(200);
	const target = { type: "trace", trace_id: traceId } as const;
	await record(projectId, {
		name: "correctness",
		target,
		value: { type: "numeric", value: 0 },
	});
	await record(projectId, {
		name: "compliant",
		target: {
			...target,
			type: "observation",
			observation_id: spans[1]!.spanId,
		},
		value: { type: "boolean", value: false },
	});
	for (let i = 0; i < 5; i++) {
		await record(projectId, {
			name: `check-${i}`,
			target: {
				...target,
				type: "observation",
				observation_id: spans[2]!.spanId,
			},
			value: { type: "categorical", value: "matched" },
		});
	}
	const reads: URLSearchParams[] = [];
	const probes: URLSearchParams[] = [];
	page.on("request", (request) => {
		const { pathname, searchParams } = new URL(request.url());
		if (pathname === "/v1/scores") reads.push(searchParams);
		if (pathname === "/v1/scores/targets/presence") probes.push(searchParams);
	});
	const row = (i: number) =>
		page.locator(`[role=treeitem][data-observation-id="${spans[i]!.spanId}"]`);
	const marker = page.getByRole("img", {
		name: "Has external scores",
		exact: true,
	});
	const trace = page.getByRole("button", {
		name: "Trace external scores",
		exact: true,
	});
	const all = page.getByRole("button", {
		name: "All external scores",
		exact: true,
	});
	const results = page.getByRole("region", {
		name: "Trace external scores",
		exact: true,
	});
	const header = page.getByTestId("trace-header");
	const stream = header.getByRole("switch", { name: /^Stream / });
	const refresh = header.getByRole("button", { name: "Refresh", exact: true });
	const heading = header.getByRole("heading", { name: "Refund request" });
	const inspector = page.getByTestId("observation-detail");
	const detail = inspector.getByRole("region", { name: /External scores/ });
	const disclosure = detail.getByRole("button", {
		name: "External scores for this observation",
		exact: true,
	});
	for (const width of [1440, 375, 320]) {
		await page.setViewportSize({ width, height: width === 1440 ? 900 : 812 });
		reads.length = probes.length = 0;
		await page.goto(`/observability/traces/${traceId}`);
		await expect(trace).toHaveAttribute("aria-expanded", "false");
		await expect(trace).toHaveText("External scores");
		await expect(all).toHaveText("All external scores");
		for (const button of [trace, all, stream, refresh]) {
			await expect(button).toBeInViewport({ ratio: 1 });
			await expectFits(button, width);
		}
		const [cardBox, streamBox, refreshBox, titleBox] = await Promise.all(
			[header, stream, refresh, heading].map((locator) =>
				locator.boundingBox(),
			),
		);
		expect(refreshBox!.y + refreshBox!.height).toBeLessThanOrEqual(titleBox!.y);
		expect(
			cardBox!.x + cardBox!.width - (refreshBox!.x + refreshBox!.width),
		).toBeLessThanOrEqual(20);
		const gap = refreshBox!.x - (streamBox!.x + streamBox!.width);
		expect(
			gap,
			`Stream sits to the left of Refresh at ${width}px`,
		).toBeGreaterThan(0);
		expect(
			gap,
			`Stream and Refresh stay adjacent at ${width}px`,
		).toBeLessThanOrEqual(12);
		expect(
			Math.abs(
				streamBox!.y +
					streamBox!.height / 2 -
					(refreshBox!.y + refreshBox!.height / 2),
			),
		).toBeLessThanOrEqual(2);
		await expectFirstBar(page, width);
		await expect(marker).toHaveCount(2);
		await expect(row(1).locator(marker)).toBeVisible();
		await expect(row(2).locator(marker)).toBeVisible();
		await expect(row(0).locator(marker)).toHaveCount(0);
		await expect(row(3).locator(marker)).toHaveCount(0);
		expect(probes).toHaveLength(1);
		expect(Object.fromEntries(probes[0]!)).toMatchObject({
			project_id: projectId,
			trace_id: traceId,
		});
		expect(probes[0]!.get("observation_ids")!.split(",").sort()).toEqual(
			spans.map((span) => span.spanId).sort(),
		);
		expect(reads).toEqual([]);
		await trace.tap();
		await expect(results.getByText("correctness")).toBeVisible();
		await expect(results.getByText("0", { exact: true })).toBeVisible();
		await expect(results.getByRole("listitem")).toHaveCount(1);
		await expectFits(results, width);
		expect(reads[0]!.get("target_type")).toBe("trace");
		await trace.tap();
		await expect(results).toHaveCount(0);
		const bar = row(1).getByTestId("waterfall-bar");
		await bar.scrollIntoViewIfNeeded();
		const before = await page
			.getByRole("main")
			.evaluate((main) => main.scrollTop);
		if (width === 1440) await bar.click();
		else await bar.tap();
		await expect(disclosure).toHaveAttribute("aria-expanded", "true");
		await expect(
			detail.getByText("External scores", { exact: true }),
		).toBeVisible();
		await expect(disclosure).toHaveAccessibleName(
			"External scores for this observation",
		);
		await expectFits(disclosure, width);
		await expect(detail).toContainText("compliant");
		await expect(detail).toContainText("false");
		await expect(detail).not.toContainText(/correctness|matched/);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		expect(
			await page.getByRole("main").evaluate((main) => main.scrollTop),
		).toBe(before);
		if (width === 1440) await expectStableFocus(bar);
		else {
			const jump = inspector.getByRole("button", {
				name: /View span external scores/,
			});
			await expect(jump).toHaveText("View span external scores ↓");
			await expectFits(jump, width);
			await jump.tap();
			await expectStableFocus(disclosure);
			await expect(detail.getByText("compliant")).toBeInViewport({ ratio: 1 });
		}
		await page.getByRole("button", { name: "Tree", exact: true }).tap();
		await expect(page.getByTestId("waterfall-bar")).toHaveCount(0);
		await expect(marker).toHaveCount(2);
		await expect(row(1).locator(marker)).toBeVisible();
		await expect(row(1).locator(marker)).toHaveAttribute(
			"title",
			"Has external scores",
		);
		await expect(row(2).locator(marker)).toBeVisible();
		await row(2).press("Enter");
		await expect(detail.getByRole("listitem")).toHaveCount(5);
		await expect(detail).toContainText("matched");
		await expect(detail).not.toContainText(/correctness|compliant/);
		await expectStableFocus(row(2));
		await row(0).tap();
		await expect(disclosure).toHaveAttribute("aria-expanded", "false");
		await expect(detail).not.toContainText(/matched|No external scores/);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expectFits(page.getByRole("main"), width);
		expect(reads.map((query) => query.get("observation_id"))).toEqual([
			null,
			spans[1]!.spanId,
			spans[2]!.spanId,
		]);
	}
});

for (const mode of ["Waterfall", "Tree"]) {
	test(`${mode} reveals the first score on an already selected root after trace refresh`, async ({
		page,
	}) => {
		const { projectId, headers, record } = await login(page);
		const traceId = hex(16);
		const spanId = hex(8);
		const ingest = await page.request.post("/v1/traces", {
			headers: { ...headers, "x-glasshouse-project-id": projectId },
			data: buildTracePayload(projectId, traceId, spanId, 1, "refund-policy"),
		});
		expect(ingest.status()).toBe(200);
		const reads: Record<string, string>[] = [];
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (url.pathname === "/v1/scores")
				reads.push(Object.fromEntries(url.searchParams));
		});
		async function presence() {
			const result = await page.waitForResponse((response) => {
				const url = new URL(response.url());
				return (
					url.pathname === "/v1/scores/targets/presence" &&
					url.searchParams.get("project_id") === projectId &&
					url.searchParams.get("trace_id") === traceId &&
					url.searchParams.get("observation_ids") === spanId
				);
			});
			expect(result.status()).toBe(200);
			return result.json();
		}
		const initial = presence();
		await page.goto(`/observability/traces/${traceId}`);
		expect(await initial).toEqual({
			trace_has_scores: false,
			observation_ids: [],
		});
		if (mode === "Tree")
			await page.getByRole("button", { name: "Tree", exact: true }).click();
		const row = page.getByRole("treeitem");
		const marker = row.getByRole("img", { name: "Has external scores" });
		const inspector = page.getByTestId("observation-detail");
		const detail = inspector.getByRole("region", { name: /External scores/ });
		const disclosure = detail.getByRole("button", {
			name: "External scores for this observation",
		});
		await expect(row).toHaveAttribute("aria-selected", "true");
		await expect(row).toHaveAttribute("data-observation-id", spanId);
		await expect(marker).toHaveCount(0);
		await expect(disclosure).toHaveAttribute("aria-expanded", "false");
		expect(reads).toEqual([]);
		await disclosure.click();
		await expect(detail).toContainText(
			"No external scores yet for this observation.",
		);
		const target = { trace_id: traceId, observation_id: spanId };
		const query = { project_id: projectId, ...target, limit: "5" };
		expect(reads).toEqual([query]);

		await record(projectId, {
			name: "compliant",
			target: { type: "observation", ...target },
			value: { type: "boolean", value: false },
		});
		const refreshed = presence();
		await page.getByTestId("refresh-trace").click();
		expect(await refreshed).toEqual({
			trace_has_scores: false,
			observation_ids: [spanId],
		});
		await expect(marker).toBeVisible();
		await expect(row).toHaveAttribute("aria-selected", "true");
		const control = mode === "Tree" ? row : row.getByTestId("waterfall-bar");
		const select = () =>
			mode === "Tree" ? control.press("Enter") : control.click();
		await select();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(inspector).toHaveAttribute("data-observation-id", spanId);
		await expect(detail).toContainText("compliant");
		await expect(detail.getByText("false", { exact: true })).toBeVisible();
		await expect(detail.getByRole("listitem")).toHaveCount(1);
		await expectStableFocus(control);
		await select();
		await expectStableFocus(control);

		await disclosure.click();
		await record(projectId, {
			name: "correctness",
			target: { type: "trace", trace_id: traceId },
			value: { type: "numeric", value: 0 },
		});
		await page.getByTestId("refresh-trace").click();
		await expect(
			page.getByRole("button", { name: "Trace external scores" }),
		).toHaveAttribute("aria-expanded", "false");
		await expect(disclosure).toHaveAttribute("aria-expanded", "false");
		expect(reads).toEqual([query, query]);
	});
}

test("a support response and its refund check have external scores independent of feedback", async ({
	page,
}) => {
	test.setTimeout(60000);
	const { projectId, headers, record, holdRead } = await login(page);
	const traceId = hex(16);
	const spanId = hex(8);
	const lookupId = hex(8);
	const data = buildFeedbackTracePayload({
		projectId,
		traceId,
		spanId,
		name: "refund-policy",
		input: { question: "Can I return a book after 40 days?" },
		output: { answer: "The return window is 30 days." },
	});
	const spans = data.resourceSpans[0]!.scopeSpans[0]!.spans;
	const lookup = {
		...spans[0]!,
		spanId: lookupId,
		parentSpanId: spanId,
		name: "order-lookup",
		attributes: [],
	};
	spans.push(lookup);
	const ingest = await page.request.post("/v1/traces", {
		headers: { ...headers, "x-glasshouse-project-id": projectId },
		data,
	});
	expect(ingest.status()).toBe(200);
	await page.goto(`/observability/traces/${traceId}`);
	await expect(page.getByTestId("trace-header")).toContainText(traceId);
	const trigger = page
		.getByTestId("trace-header")
		.getByRole("button", { name: "All external scores", exact: true });
	const panel = page.getByRole("dialog", {
		name: "External scores",
		exact: true,
	});
	const dismiss = panel.getByRole("button", { name: "Close external scores" });
	const inspector = page.getByTestId("observation-detail");
	const scoped = inspector.getByRole("region", { name: /External scores/ });
	const disclosure = inspector.getByRole("button", {
		name: "External scores for this observation",
	});
	await expect(disclosure).toHaveAttribute("aria-expanded", "false");
	await disclosure.click();
	await expect(scoped).toContainText(
		"No external scores yet for this observation.",
	);
	await trigger.press("Enter");
	await expect(panel).toContainText(
		"No external scores yet for this trace or its observations.",
	);
	await expect(dismiss).toBeFocused();
	for (const score of [
		{
			name: "correctness",
			target: { type: "trace", trace_id: traceId },
			value: { type: "numeric", value: 0.95 },
		},
		{
			name: "compliant",
			target: {
				type: "observation",
				trace_id: traceId,
				observation_id: spanId,
			},
			value: { type: "boolean", value: false },
		},
	] as const) {
		await record(projectId, score);
	}
	await panel.getByRole("button", { name: "Refresh scores" }).click();
	const response = panel
		.getByRole("listitem")
		.filter({ hasText: "correctness" });
	const observation = panel
		.getByRole("listitem")
		.filter({ hasText: "compliant" });
	await expect(response.getByText("Trace", { exact: true })).toBeVisible();
	await expect(response.getByText("0.95")).toBeVisible();
	await expect(response).toContainText("support-checks · v1");
	await expect(observation.getByText("false")).toBeVisible();
	const openRefund = observation.getByRole("button", { name: /Open span/ });
	await expect(openRefund).toHaveAccessibleDescription(`Observation ${spanId}`);
	await openRefund.click();
	await expect(panel).toHaveCount(0);
	await expectStableFocus(
		inspector.getByRole("heading", { name: "refund-policy" }),
	);
	await expect(scoped).toContainText("compliant");
	await expect(scoped).not.toContainText("correctness");
	const feedback = page.getByRole("button", { name: "Thumbs up trace" });
	await feedback.click();
	await expect(feedback).toHaveAttribute("aria-pressed", "true");
	await page.reload();
	await expect(feedback).toHaveAttribute("aria-pressed", "true");
	await trigger.click();
	await expect(panel.getByRole("listitem")).toHaveCount(2);
	await page.keyboard.press("Shift+Tab");
	await expect(response.getByText("Provenance")).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(dismiss).toBeFocused();
	await expect(response.getByRole("link")).toHaveCount(0);
	await expect(response.getByRole("button")).toHaveCount(0);
	const target = {
		type: "observation",
		trace_id: traceId,
		observation_id: lookupId,
	} as const;
	const saved = await record(projectId, {
		name: "order-status",
		target,
		value: { type: "categorical", value: "matched" },
	});
	const refresh = panel.getByRole("button", { name: "Refresh scores" });
	async function refreshWithFocusOn(...controls: Locator[]) {
		await expect(dismiss).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(refresh).toBeFocused();
		const request = await holdRead(traceId, () => page.keyboard.press("Enter"));
		const response = await request.fetch();
		expect(response.status()).toBe(200);
		for (const control of controls) {
			await page.keyboard.press("Tab");
			await expect(control).toBeFocused();
		}
		await request.fulfill({ response });
	}
	await refreshWithFocusOn(openRefund);
	await expect(panel.getByRole("listitem")).toHaveCount(3);
	await expectStableFocus(openRefund);
	const order = panel.getByRole("listitem").filter({ hasText: "order-status" });
	const view = order.getByRole("button", { name: /Open span/ });
	const close = inspector.getByRole("button", { name: "Close inspector" });
	const heading = inspector.getByRole("heading", { name: "order-lookup" });
	const refundRow = page.getByRole("treeitem", { name: /refund-policy/ });
	const lookupRow = page.getByRole("treeitem", { name: /order-lookup/ });

	await page.setViewportSize({ width: 1440, height: 900 });
	await page.keyboard.press("Escape");
	await expectStableFocus(trigger);
	await expect(
		lookupRow.getByRole("img", { name: "Has external scores" }),
	).toBeVisible();
	await close.click();
	await trigger.press("Enter");
	await page.keyboard.press("Escape");
	await page.keyboard.press("Enter");
	await expectStableFocus(dismiss);
	await view.press("Enter");
	await expectStableFocus(heading);
	await disclosure.press("Enter");
	await expect(scoped).toContainText("order-status");
	await refundRow.press("Enter");
	await expect(disclosure).toHaveAttribute("aria-expanded", "true");
	await expect(scoped).toContainText("compliant");

	for (const width of [1440, 1280, 768, 375, 320]) {
		const height = width === 1440 ? 900 : width <= 375 ? 812 : 800;
		await page.setViewportSize({ width, height });
		await page.goto(`/observability/traces/${traceId}`);
		await expect(feedback).toHaveAttribute("aria-pressed", "true");
		await expect(page.getByTestId("trace-summary")).toBeInViewport({
			ratio: 1,
		});
		await expect(trigger).toBeInViewport({ ratio: 1 });
		await expectFirstBar(page, width);
		if (width <= 375) {
			// Wider system font metrics can wrap both the actions and metadata.
			await page.evaluate(() => {
				document.body.style.letterSpacing = "0.5px";
			});
			await expectFirstBar(page, width);
			await expectFits(page.getByRole("main"), width);
			await page.evaluate(() => {
				document.body.style.letterSpacing = "";
			});
		}
		await expect(page.getByText("order-status")).toHaveCount(0);
		await expect(disclosure).toHaveAttribute("aria-expanded", "false");
		if (width >= 1280)
			await expect(
				inspector.getByText("Trace ID", { exact: true }),
			).toBeInViewport();
		await expectFits(page.getByRole("main"), width);
		const workspace = page.getByTestId("trace-workspace");
		const before = await workspace.boundingBox();
		await trigger.tap();
		await expect(panel).toBeInViewport({ ratio: 1 });
		await expect(observation.getByText("refund-policy")).toBeVisible();
		await expect(response.getByText("0.95")).toBeVisible();
		expect(await workspace.boundingBox()).toEqual(before);
		await observation.getByText("Provenance").tap();
		await expect(observation.getByText(spanId, { exact: true })).toBeVisible();
		await expectFits(panel, width);
		await dismiss.tap();
		await expectStableFocus(trigger);
		await close.click();
		await expect(inspector).toHaveCount(0);
		if (width === 375) {
			await page
				.getByRole("button", { name: "Collapse all", exact: true })
				.tap();
			await expect(lookupRow).toHaveCount(0);
		}
		if (width === 1280) {
			await trigger.press("Enter");
			await expect(view).toBeVisible();
			await expect(dismiss).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(refresh).toBeFocused();
			await page.keyboard.press("Tab");
			await expect(view).toBeFocused();
			await page.keyboard.press("Enter");
		} else {
			await trigger.tap();
			await view.tap();
		}
		await expect(panel).toHaveCount(0);
		await expectStableFocus(heading);
		await expect(inspector).toHaveAttribute("data-observation-id", lookupId);
		await expect(lookupRow).toHaveAttribute("aria-selected", "true");
		await expect(inspector.getByTestId("detail-overview")).toBeVisible();
		await inspector.getByRole("tab", { name: "Metadata" }).tap();
		await expect(inspector.getByTestId("detail-metadata")).toBeVisible();
		await disclosure.tap();
		await expect(
			inspector.getByRole("tab", { name: "Metadata" }),
		).toHaveAttribute("aria-selected", "true");
		await expect(inspector).toHaveAttribute("data-observation-id", lookupId);
		await expect(scoped.getByRole("listitem")).toHaveCount(1);
		const spanRefresh = scoped.getByRole("button", { name: "Refresh scores" });
		const spanLabel = scoped.getByText("External scores", { exact: true });
		const chevron = disclosure.locator("svg");
		await spanRefresh.scrollIntoViewIfNeeded();
		const [labelBox, refreshBox, chevronBox] = await Promise.all(
			[spanLabel, spanRefresh, chevron].map((element) => element.boundingBox()),
		);
		expect(labelBox).not.toBeNull();
		expect(refreshBox).not.toBeNull();
		expect(chevronBox).not.toBeNull();
		const centerY = (box: NonNullable<typeof refreshBox>) =>
			box.y + box.height / 2;
		expect(Math.abs(centerY(labelBox!) - centerY(refreshBox!))).toBeLessThan(2);
		expect(Math.abs(centerY(refreshBox!) - centerY(chevronBox!))).toBeLessThan(
			2,
		);
		expect(labelBox!.x + labelBox!.width).toBeLessThan(refreshBox!.x);
		expect(refreshBox!.x + refreshBox!.width).toBeLessThan(chevronBox!.x);
		if (width >= 375) {
			expect(
				await spanLabel.evaluate((element) => {
					const labelText = document.createRange();
					labelText.selectNodeContents(element);
					return labelText.getClientRects().length;
				}),
				`External scores label wraps at ${width}px`,
			).toBe(1);
		}
		if (width === 375) {
			await disclosure.focus();
			await page.keyboard.press("Tab");
			await expect(spanRefresh).toBeFocused();
			const pending = await holdRead(
				traceId,
				() => spanRefresh.tap(),
				lookupId,
			);
			try {
				await expect(disclosure).toHaveAttribute("aria-expanded", "true");
				await expect(
					scoped.getByRole("button", { name: "Refreshing scores…" }),
				).toHaveAttribute("aria-disabled", "true");
			} finally {
				await pending.continue();
			}
			await expect(spanRefresh).toHaveAttribute("aria-disabled", "false");
			await chevron.tap();
			await expect(disclosure).toHaveAttribute("aria-expanded", "false");
			await expect(spanRefresh).toHaveCount(0);
			await spanLabel.tap();
			await expect(disclosure).toHaveAttribute("aria-expanded", "true");
		}
		await scoped.getByText("order-status").scrollIntoViewIfNeeded();
		await expect(scoped.getByText("order-status")).toBeInViewport();
		await expect(scoped).toContainText("matched");
		await expect(scoped).toContainText("categorical");
		await expect(scoped).toContainText("support-checks · v1");
		await expect(scoped).not.toContainText(/compliant|correctness/);
		await scoped.getByText("Provenance").click();
		await expect(scoped.getByText(saved.writer_id)).toBeVisible();
		await expect(scoped.getByText(saved.created_at)).toBeVisible();
		for (const element of [page.getByRole("main"), inspector, scoped]) {
			await expectFits(element, width);
		}
		await page.keyboard.press("Escape");
		await expectStableFocus(trigger);
		await refundRow.press("Enter");
		await expect(inspector).toHaveAttribute("data-observation-id", spanId);
		await expect(disclosure).toHaveAttribute("aria-expanded", "true");
		await expect(scoped.getByRole("listitem")).toHaveCount(1);
		await expect(scoped).toContainText("compliant");
		await expect(scoped).toContainText("false");
		await expect(scoped).not.toContainText(/order-status|correctness/);
		await expect(feedback).toHaveAttribute("aria-pressed", "true");
	}
	await page.setViewportSize({ width: 1280, height: 800 });
	await trigger.click();
	await expect(panel.getByRole("listitem")).toHaveCount(3);
	for (let i = 0; i < 5; i++) {
		await record(projectId, {
			name: `match-${i}`,
			target,
			value: { type: "numeric", value: i },
		});
	}
	const provenance = order.getByText("Provenance");
	await refreshWithFocusOn(view, provenance);
	await expect(panel.getByRole("listitem")).toHaveCount(5);
	await expect(panel).not.toContainText("order-status");
	await expect(provenance).toHaveCount(0);
	await expectStableFocus(refresh);
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	await expectStableFocus(trigger);
	await page.getByRole("button", { name: "Tree", exact: true }).click();
	await lookupRow.tap();
	await expect(disclosure).toHaveAttribute("aria-expanded", "true");
	await expect(scoped.getByRole("listitem")).toHaveCount(5);
	await expect(scoped).not.toContainText("order-status");
	const next = page.waitForResponse((res) => {
		const url = new URL(res.url());
		return url.pathname === "/v1/scores" && url.searchParams.has("cursor");
	});
	await scoped.getByRole("button", { name: "Load more scores" }).click();
	const responsePage = await next;
	expect(responsePage.status()).toBe(200);
	const url = new URL(responsePage.url());
	expect(Object.fromEntries(url.searchParams)).toMatchObject({
		project_id: projectId,
		trace_id: traceId,
		observation_id: lookupId,
		limit: "5",
	});
	await expect(scoped.getByRole("listitem")).toHaveCount(6);
	await expect(scoped).toContainText("order-status");
	await expect(scoped).not.toContainText(/compliant|correctness/);
	url.searchParams.set("observation_id", spanId);
	expect((await page.request.get(url.toString())).status()).toBe(400);
	await trigger.click();
	await expect(panel.getByRole("listitem")).toHaveCount(5);
	await expect(observation).toHaveCount(0);
	await panel.getByRole("button", { name: "Load more scores" }).press("Enter");
	await expect(panel.getByRole("listitem")).toHaveCount(8);
	await expect(panel.getByRole("listitem").nth(5)).toBeFocused();
	await openRefund.tap();
	await disclosure.tap();
	await expect(scoped.getByRole("listitem")).toHaveCount(1);
	await expect(scoped).toContainText("compliant");
	await expect(scoped).not.toContainText(/match-|order-status|correctness/);
});

test("a failed refresh keeps score focus inside the dialog for Escape and retry", async ({
	page,
}) => {
	const { projectId, headers, record, holdRead } = await login(page);
	const traceId = hex(16);
	const spanId = hex(8);
	const ingest = await page.request.post("/v1/traces", {
		headers: { ...headers, "x-glasshouse-project-id": projectId },
		data: buildTracePayload(projectId, traceId, spanId, 1, "refund-policy"),
	});
	expect(ingest.status()).toBe(200);
	await record(projectId, {
		name: "compliant",
		target: { type: "observation", trace_id: traceId, observation_id: spanId },
		value: { type: "boolean", value: false },
	});
	await page.goto(`/observability/traces/${traceId}`);
	const trigger = page
		.getByTestId("trace-header")
		.getByRole("button", { name: "All external scores", exact: true });
	const panel = page.getByRole("dialog", {
		name: "External scores",
		exact: true,
	});
	const view = panel.getByRole("button", { name: "Open span: refund-policy" });
	const refresh = panel.getByRole("button", { name: "Refresh scores" });
	const retry = panel.getByRole("button", { name: "Retry scores" });
	const alert = panel.getByRole("alert");

	const initial = await holdRead(traceId, () => trigger.press("Enter"));
	await expect(panel.getByRole("status")).toHaveText(
		"Loading external scores…",
	);
	await expect(panel.getByRole("listitem")).toHaveCount(0);
	await expect(refresh).toBeDisabled();
	await initial.continue();

	async function failRefresh() {
		await expect(view).toHaveAccessibleDescription(`Observation ${spanId}`);
		await page.keyboard.press("Tab");
		await expect(refresh).toBeFocused();
		const request = await holdRead(traceId, () => page.keyboard.press("Enter"));
		await page.keyboard.press("Tab");
		await expect(view).toBeFocused();
		await request.fulfill({
			status: 503,
			json: { code: "SERVICE_UNAVAILABLE" },
		});
		await expect(alert).toContainText("Could not load external scores.");
		await expect(retry).toBeEnabled();
		await expect.soft(view).toBeFocused();
	}

	await failRefresh();
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	await expectStableFocus(trigger);

	await page.keyboard.press("Enter");
	await failRefresh();
	await record(projectId, {
		name: "correctness",
		target: { type: "trace", trace_id: traceId },
		value: { type: "numeric", value: 1 },
	});
	await page.keyboard.press("Shift+Tab");
	await expect(retry).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(panel.getByText("correctness")).toBeVisible();
	await expect(panel.getByText("compliant")).toBeVisible();
	await expect(alert).toHaveCount(0);
	await expectStableFocus(refresh);
});

test("long results scroll inside the dialog without displacing the waterfall", async ({
	page,
}) => {
	const { projectId, headers, record } = await login(page);
	const traceId = hex(16);
	const spanId = hex(8);
	const name = "synthetic".repeat(12);
	const ingest = await page.request.post("/v1/traces", {
		headers: { ...headers, "x-glasshouse-project-id": projectId },
		data: buildTracePayload(projectId, traceId, spanId, 4, name),
	});
	expect(ingest.status()).toBe(200);
	const category = "a".repeat(64);
	for (let i = 0; i < 6; i++)
		await record(projectId, {
			name: `${"m".repeat(63)}${i}`,
			target: {
				type: "observation",
				trace_id: traceId,
				observation_id: spanId,
			},
			value: { type: "categorical", value: category },
		});
	const reads: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/v1/scores")
			reads.push(request.method());
	});
	for (const width of [375, 320]) {
		await page.setViewportSize({ width, height: 812 });
		reads.length = 0;
		await page.goto(`/observability/traces/${traceId}`);
		const inspector = page.getByTestId("observation-detail");
		await expect(
			inspector.getByRole("button", { name: "Thumbs up Observation" }),
		).toBeEnabled();
		const bar = page.getByTestId("waterfall-bar").first();
		await expect(
			page.getByRole("img", { name: "Has external scores" }),
		).toHaveCount(1);
		await expect(
			page.getByRole("button", { name: "Trace external scores" }),
		).toHaveCount(0);
		await expectFirstBar(page, width);
		expect(reads).toEqual([]);
		await expectFits(page.getByRole("main"), width);
		await page.getByRole("button", { name: "Zoom in" }).tap();
		const pane = page.getByTestId("span-tree");
		const scroll = await pane.evaluate((tree) => {
			tree.scrollLeft = tree.scrollWidth;
			return tree.scrollLeft;
		});
		expect(scroll).toBeGreaterThan(0);
		await expectFits(page.getByRole("main"), width);
		const end = await bar.evaluate((node) => {
			const rect = node.getBoundingClientRect();
			return (
				document.elementFromPoint(
					rect.right - 4,
					rect.top + rect.height / 2,
				) === node
			);
		});
		expect(end).toBe(true);
		await page.getByTestId("zoom-to-fit").tap();
		await expectFirstBar(page, width);
		const before = await bar.boundingBox();
		await page
			.getByRole("button", { name: "All external scores", exact: true })
			.tap();
		const dialog = page.getByRole("dialog", {
			name: "External scores",
			exact: true,
		});
		await expectFits(
			dialog.getByRole("heading", { name: "External scores", exact: true }),
			width,
		);
		await dialog.getByRole("button", { name: "Load more scores" }).tap();
		await expect(dialog.getByText(category)).toHaveCount(6);
		await dialog.getByText("Provenance").last().tap();
		await expect(
			dialog.getByText(spanId, { exact: true }).last(),
		).toBeVisible();
		await expectFits(dialog, width);
		await expect(dialog).toBeInViewport({ ratio: 1 });
		await expect(
			dialog.getByRole("button", { name: "Close external scores" }),
		).toBeInViewport({ ratio: 1 });
		expect(await bar.boundingBox()).toEqual(before);
		await dialog
			.getByRole("button", { name: /Open span/ })
			.last()
			.tap();
		await expectStableFocus(inspector.getByRole("heading", { name }));
		await inspector.getByRole("button", { name: /External scores/ }).tap();
		await expect(inspector.getByText(category)).toHaveCount(5);
		await expectFits(inspector, width);
		await expectFits(page.getByRole("main"), width);
	}
});

test("opens a score beyond the snapshot and reports real telemetry expiry without switching inspectors", async ({
	page,
}) => {
	const { headers, record, projectId: original } = await login(page);
	const traceId = hex(16);
	const slug = `synthetic-${traceId}`;
	const created = await page.request.post("/v1/projects", {
		headers,
		data: { name: slug, slug },
	});
	expect(created.status()).toBe(201);
	const project = await created.json();
	expect(project.slug).toBe(slug);
	const projectId = project.id;
	expect(projectId).not.toBe(original);
	await page.reload();
	const selector = page.getByTestId("project-selector");
	await selector.selectOption(projectId);
	const root = hex(8);
	const data = buildTracePayload(
		projectId,
		traceId,
		root,
		16,
		"synthetic-check",
	);
	const spans = data.resourceSpans[0]!.scopeSpans[0]!.spans;
	for (const [index, span] of spans.entries()) {
		const start = 1700000000000000000n + BigInt(index) * 1000000n;
		span.startTimeUnixNano = String(start);
		span.endTimeUnixNano = String(start + (index ? 1000000n : 16000000n));
	}
	const last = spans.at(-1)!;
	last.parentSpanId = spans.at(-2)!.spanId;
	const ingest = await page.request.post("/v1/traces", {
		headers: { ...headers, "x-glasshouse-project-id": projectId },
		data,
	});
	expect(ingest.status()).toBe(200);
	await record(projectId, {
		name: "late-step",
		target: {
			type: "observation",
			trace_id: traceId,
			observation_id: last.spanId,
		},
		value: { type: "numeric", value: 0 },
	});
	await page.goto(`/observability/traces/${traceId}`);
	const trigger = page.getByRole("button", {
		name: "All external scores",
		exact: true,
	});
	const panel = page.getByRole("dialog", {
		name: "External scores",
		exact: true,
	});
	const view = panel.getByRole("button", { name: /Open span/ });
	const inspector = page.getByTestId("observation-detail");
	const row = page.getByRole("treeitem", { name: last.name });
	await expect(page.getByTestId("span-row")).toHaveCount(7);
	await expect(row).toHaveCount(0);
	await expect(inspector).toHaveAttribute("data-observation-id", root);
	const reads: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === `/v1/traces/${traceId}`) reads.push(url.search);
	});
	const detailResponse = () =>
		page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				url.pathname === `/v1/traces/${traceId}` &&
				url.searchParams.get("project_id") === projectId &&
				url.searchParams.get("observation_id") === last.spanId
			);
		});
	await trigger.press("Enter");
	await expect(view).toHaveAccessibleDescription(`Observation ${last.spanId}`);
	const result = detailResponse();
	await view.press("Enter");
	const detail = await result;
	expect(detail.status()).toBe(200);
	expect((await detail.json()).observations).toEqual([
		expect.objectContaining({
			observation_id: last.spanId,
			trace_id: traceId,
			project_id: projectId,
		}),
	]);
	await expect(panel).toHaveCount(0);
	await expectStableFocus(inspector.getByRole("heading", { name: last.name }));
	await inspector.getByRole("button", { name: /External scores/ }).click();
	await expect(inspector).toContainText("late-step");
	await expect(row).toHaveAttribute("aria-selected", "true");
	await expect(page.getByTestId("span-row")).toHaveCount(8);
	expect(reads).toHaveLength(1);
	await expect(
		page.getByRole("button", { name: "Load remaining observations" }),
	).toBeVisible();
	await selector.selectOption(original);
	await expect(page.getByTestId("trace-not-found")).toBeVisible();
	await trigger.click();
	await expect(panel).toContainText(
		"No external scores yet for this trace or its observations.",
	);
	await expect(page.getByText("late-step")).toHaveCount(0);
	await page.keyboard.press("Escape");
	await selector.selectOption(projectId);
	await expect(inspector).toHaveAttribute("data-observation-id", root);
	await expect(row).toHaveCount(0);
	await trigger.click();
	await expect(view).toBeVisible();

	// Run actual retention only in the disposable Project created above.
	const preview = await page.request.post("/v1/governance/retention/preview", {
		headers,
		data: { project_id: projectId },
	});
	expect(preview.status()).toBe(200);
	const { counts, preview_id, policy_version_id } = await preview.json();
	expect(counts.traces).toBe(1);
	const run = await page.request.post("/v1/governance/retention/runs", {
		headers,
		data: { project_id: projectId, preview_id, policy_version_id },
	});
	expect(run.status()).toBe(200);
	expect(await run.json()).toMatchObject({
		status: "completed",
		counts: { traces: 1 },
	});
	const missing = detailResponse();
	await view.tap();
	expect((await missing).status()).toBe(404);
	await expect(panel.getByRole("status")).toContainText(
		"Observation unavailable",
	);
	await expect(inspector).toHaveAttribute("data-observation-id", root);
	await expect(row).toHaveCount(0);
	await page.reload();
	await expect(page.getByTestId("trace-not-found")).toBeVisible();
	await trigger.tap();
	await expect(panel).toContainText("late-step");
	await expect(panel.getByRole("status")).toContainText(
		"Observation unavailable",
	);
	await expect(view).toHaveCount(0);
	await expect(inspector).toHaveCount(0);
});
