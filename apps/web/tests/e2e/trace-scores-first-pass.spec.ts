import { expect, test } from "@playwright/test";
import { buildFeedbackTracePayload, hex } from "../fixtures/otlp-traces";
import { fillLocalPassword, LOCAL_USER } from "./local-auth";

test("a support response and its refund check have API scores independent of feedback", async ({
	page,
}) => {
	await page.goto("/login");
	await page.getByLabel(/Username/i).fill(LOCAL_USER);
	await fillLocalPassword(page);
	await page.getByRole("button", { name: /Sign in/i }).click();
	await page.waitForURL((url) => url.pathname === "/");
	const selector = page.getByTestId("project-selector");
	await selector.selectOption({ label: "E2E Project" });
	const projectId = await selector.inputValue();
	const traceId = hex(16);
	const spanId = hex(8);
	const session = await page.request.get("/v1/auth/session");
	expect(session.status()).toBe(200);
	const headers = { "x-glasshouse-csrf": (await session.json()).csrf_token };
	const ingest = await page.request.post("/v1/traces", {
		headers: { ...headers, "x-glasshouse-project-id": projectId },
		data: buildFeedbackTracePayload({
			projectId,
			traceId,
			spanId,
			name: "refund-policy",
			input: { question: "Can I return a book after 40 days?" },
			output: { answer: "The return window is 30 days." },
		}),
	});
	expect(ingest.status()).toBe(200);
	await page.goto(`/observability/traces/${traceId}`);
	await expect(page.getByTestId("trace-header")).toContainText(traceId);
	const panel = page.getByRole("region", { name: "API scores" });
	await expect(panel).toContainText("No API scores yet");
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
	]) {
		const write = await page.request.post("/v1/scores", {
			headers: { ...headers, "Idempotency-Key": `${traceId}.${score.name}` },
			data: {
				project_id: projectId,
				...score,
				evaluator: { name: "support-checks", version: "v1" },
			},
		});
		expect(write.status()).toBe(201);
		const saved = await write.json();
		expect(saved).toMatchObject({ ...score, source: "api" });
		const read = await page.request.get(
			`/v1/scores/${saved.id}?project_id=${projectId}`,
		);
		expect(await read.json()).toEqual(saved);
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
	const feedback = page.getByRole("button", { name: "Thumbs up trace" });
	await feedback.click();
	await expect(feedback).toHaveAttribute("aria-pressed", "true");
	await page.reload();
	await expect(feedback).toHaveAttribute("aria-pressed", "true");
	await expect(panel.getByRole("listitem")).toHaveCount(2);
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
	}
});
