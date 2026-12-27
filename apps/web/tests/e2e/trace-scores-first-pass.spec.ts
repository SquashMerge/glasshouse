import { expect, test, type Page } from "@playwright/test";
import {
	buildFeedbackTracePayload,
	buildTracePayload,
	hex,
} from "../fixtures/otlp-traces";
import type { ApiScore } from "../../src/lib/api";
import { fillLocalPassword, LOCAL_USER } from "./local-auth";

test.use({ hasTouch: true });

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
	return { projectId, headers, record };
}

test("a support response and its refund check have API scores independent of feedback", async ({
	page,
}) => {
	const { projectId, headers, record } = await login(page);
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
	const panel = page.getByRole("region", { name: "API scores", exact: true });
	const inspector = page.getByTestId("observation-detail");
	const scoped = inspector.getByRole("region", { name: /API scores/ });
	await expect(panel).toContainText("No API scores yet");
	await expect(scoped).toContainText("No API scores yet for this observation.");
	expect(
		await panel.evaluate((element) =>
			element.previousElementSibling?.getAttribute("data-testid"),
		),
	).toBe("trace-header");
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
	await expect(observation).toContainText(`Observation ${spanId}`);
	await observation.getByRole("button", { name: "View observation" }).click();
	await expect(scoped).toContainText("compliant");
	await expect(scoped).not.toContainText("correctness");
	const feedback = page.getByRole("button", { name: "Thumbs up trace" });
	await feedback.click();
	await expect(feedback).toHaveAttribute("aria-pressed", "true");
	await page.reload();
	await expect(feedback).toHaveAttribute("aria-pressed", "true");
	await expect(panel.getByRole("listitem")).toHaveCount(2);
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
	await refresh.click();
	await expect(panel.getByRole("listitem")).toHaveCount(3);
	const view = panel
		.getByRole("listitem")
		.filter({ hasText: "order-status" })
		.getByRole("button", { name: "View observation" });
	const close = inspector.getByRole("button", { name: "Close inspector" });
	const heading = inspector.getByRole("heading", { name: "order-lookup" });
	const refundRow = page.getByRole("treeitem", { name: /refund-policy/ });
	const lookupRow = page.getByRole("treeitem", { name: /order-lookup/ });

	// A pending return to the workspace must not steal focus after a quick reopen.
	await page.setViewportSize({ width: 1440, height: 1720 });
	await close.click();
	await view.press("Enter");
	await expect(scoped).toContainText("order-status");
	await expect(heading).toBeFocused();
	await refundRow.press("Enter");
	await expect(scoped).toContainText("compliant");

	for (const width of [1280, 768, 375]) {
		await page.setViewportSize({ width, height: 800 });
		await expect(observation.getByText(spanId)).toBeVisible();
		await expect(response.getByText("0.95")).toBeVisible();
		await expect
			.poll(
				() =>
					panel.evaluate((element) => {
						const bounds = element.getBoundingClientRect();
						return Math.max(
							element.scrollWidth - element.clientWidth,
							bounds.right - window.innerWidth,
							-bounds.left,
						);
					}),
				{ message: `API scores fit at ${width}px` },
			)
			.toBeLessThanOrEqual(0);
		await close.click();
		await expect(inspector).toHaveCount(0);
		if (width === 375) {
			await page
				.getByRole("button", { name: "Collapse all", exact: true })
				.tap();
			await expect(lookupRow).toHaveCount(0);
		}
		if (width === 1280) {
			await refresh.focus();
			await page.keyboard.press("Tab");
			await expect(view).toBeFocused();
			await page.keyboard.press("Enter");
		} else await view.tap();
		await expect(heading).toBeFocused();
		await expect(heading).toBeInViewport({ ratio: 1 });
		await expect(inspector).toHaveAttribute("data-observation-id", lookupId);
		await expect(lookupRow).toHaveAttribute("aria-selected", "true");
		await expect(scoped.getByRole("listitem")).toHaveCount(1);
		await expect(scoped.getByText("order-status")).toBeInViewport();
		await expect(scoped).toContainText("matched");
		await expect(scoped).toContainText("categorical");
		await expect(scoped).toContainText("support-checks · v1");
		await expect(scoped).not.toContainText(/compliant|correctness/);
		await scoped.getByText("Writer and time").click();
		await expect(scoped.getByText(saved.writer_id)).toBeVisible();
		await expect(scoped.getByText(saved.created_at)).toBeVisible();
		for (const element of [page.getByRole("main"), inspector, scoped]) {
			expect(
				await element.evaluate((node) => node.scrollWidth - node.clientWidth),
				`No overflow at ${width}px`,
			).toBeLessThanOrEqual(0);
		}
		await page.keyboard.press("Escape");
		await expect(view).toBeFocused();
		await refundRow.press("Enter");
		await expect(inspector).toHaveAttribute("data-observation-id", spanId);
		await expect(scoped.getByRole("listitem")).toHaveCount(1);
		await expect(scoped).toContainText("compliant");
		await expect(scoped).toContainText("false");
		await expect(scoped).not.toContainText(/order-status|correctness/);
		await expect(feedback).toHaveAttribute("aria-pressed", "true");
	}
	await page.setViewportSize({ width: 1280, height: 800 });
	for (let i = 0; i < 5; i++) {
		await record(projectId, {
			name: `match-${i}`,
			target,
			value: { type: "numeric", value: i },
		});
	}
	await refresh.click();
	await expect(panel.getByRole("listitem")).toHaveCount(5);
	await expect(panel).not.toContainText("order-status");
	await page.getByRole("button", { name: "Tree", exact: true }).click();
	await lookupRow.tap();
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
	await expect(observation).toHaveCount(0);
	await panel.getByRole("button", { name: "Load more scores" }).click();
	await observation.getByRole("button", { name: "View observation" }).tap();
	await expect(scoped.getByRole("listitem")).toHaveCount(1);
	await expect(scoped).toContainText("compliant");
	await expect(scoped).not.toContainText(/match-|order-status|correctness/);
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
	const panel = page.getByRole("region", { name: "API scores", exact: true });
	const view = panel.getByRole("button", { name: "View observation" });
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
	await expect(
		inspector.getByRole("heading", { name: last.name }),
	).toBeFocused();
	await expect(inspector).toContainText("late-step");
	await expect(row).toHaveAttribute("aria-selected", "true");
	await expect(page.getByTestId("span-row")).toHaveCount(8);
	expect(reads).toHaveLength(1);
	await expect(
		page.getByRole("button", { name: "Load remaining observations" }),
	).toBeVisible();
	await selector.selectOption(original);
	await expect(page.getByTestId("trace-not-found")).toBeVisible();
	await expect(panel).toContainText("No API scores yet");
	await expect(page.getByText("late-step")).toHaveCount(0);
	await selector.selectOption(projectId);
	await expect(inspector).toHaveAttribute("data-observation-id", root);
	await expect(row).toHaveCount(0);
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
	await expect(panel).toContainText("late-step");
	await expect(panel.getByRole("status")).toContainText(
		"Observation unavailable",
	);
	await expect(view).toHaveCount(0);
	await expect(inspector).toHaveCount(0);
});
