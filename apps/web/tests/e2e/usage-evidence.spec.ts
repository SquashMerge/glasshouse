import { expect, type Locator, type Page, test } from "@playwright/test";
import { hex } from "../fixtures/otlp-traces";
import { loginAndSelectE2eProject, selectProject } from "./project-fixture";

test.use({ hasTouch: true });

const text = (key: string, stringValue: string) => ({
	key,
	value: { stringValue },
});
const count = (key: string, intValue: string) => ({ key, value: { intValue } });
const input = "gen_ai.usage.input_tokens";
const output = "gen_ai.usage.output_tokens";

function call(
	traceId: string,
	name: string,
	ms: number,
	attributes: (ReturnType<typeof text> | ReturnType<typeof count>)[] = [],
) {
	return {
		traceId,
		name,
		spanId: hex(8),
		kind: 3,
		startTimeUnixNano: String(BigInt(ms) * 1_000_000n),
		endTimeUnixNano: String(BigInt(ms + 200) * 1_000_000n),
		attributes: [text("openinference.span.kind", "LLM"), ...attributes],
	};
}

async function ingest(
	page: Page,
	projectId: string,
	spans: ReturnType<typeof call>[],
) {
	const session = await page.request.get("/v1/auth/session");
	expect(session.status()).toBe(200);
	const response = await page.request.post("/v1/traces", {
		headers: {
			"x-glasshouse-csrf": (await session.json()).csrf_token,
			"x-glasshouse-project-id": projectId,
		},
		data: {
			resourceSpans: [
				{
					resource: {
						attributes: [
							text("glasshouse.project.id", projectId),
							text("service.name", "synthetic"),
						],
					},
					scopeSpans: [{ spans }],
				},
			],
		},
	});
	expect(response.status()).toBe(200);
}

async function fits(target: Locator) {
	await expect(target).toBeVisible();
	expect(
		await target.evaluate((el) => {
			const rect = el.getBoundingClientRect();
			return Math.max(
				el.scrollWidth - el.clientWidth,
				-rect.left,
				rect.right - window.innerWidth,
				document.documentElement.scrollWidth - window.innerWidth,
			);
		}),
	).toBeLessThanOrEqual(0);
}

async function capture(target: Locator, name: string) {
	await fits(target);
	if (process.env.TRACE_CAPTURE === "1") {
		await target.screenshot({
			path: test.info().outputPath(`${name}.png`),
			animations: "disabled",
		});
	}
}

for (const [device, width, height] of [
	["desktop", 1440, 900],
	["phone", 390, 915],
] as const) {
	const activate = (button: Locator) =>
		device === "phone" ? button.tap() : button.click();

	test(`${device}: whole Trace usage includes an unloaded call and preserves Tree selection on refresh`, async ({
		page,
	}) => {
		const { id } = await loginAndSelectE2eProject(page);
		const trace = hex(16);
		const ms = Date.now() - 5000;
		const root = {
			...call(trace, "Synthetic support request", ms),
			kind: 1,
			attributes: [
				text("openinference.span.kind", "AGENT"),
				count(input, "700"),
			],
		};
		const child = {
			...call(trace, "First response", ms + 1, [
				count(input, "2"),
				count(output, "0"),
			]),
			parentSpanId: root.spanId,
		};
		const steps = Array.from({ length: 5 }, (_, index) => ({
			...call(trace, `Check ${index}`, ms + 2 + index),
			kind: 1,
			parentSpanId: root.spanId,
		}));
		const last = {
			...call(trace, "Follow up", ms + 10, [count(input, "9007199254740991")]),
			parentSpanId: root.spanId,
		};
		await ingest(page, id, [root, child, ...steps, last]);
		const path = `/v1/traces/${trace}`;
		const reads: URL[] = [];
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (url.pathname === path) reads.push(url);
		});
		await page.setViewportSize({ width, height });
		await page.goto(`/observability/traces/${trace}`);
		const toggle = page.getByRole("button", { name: "Token usage" });
		const bar = page.getByTestId("waterfall-bar").first();
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await expect(page.getByTestId("trace-summary")).toBeInViewport({
			ratio: 1,
		});
		await expect(bar).toBeInViewport({ ratio: 1 });
		await expect(page.getByTestId("span-row")).toHaveCount(7);
		await expect(page.getByTestId("span-tree")).not.toContainText("Follow up");
		const first = page.getByRole("treeitem", { name: /First response/ });
		await activate(first.getByTestId("waterfall-bar"));
		await activate(page.getByRole("button", { name: "Tree", exact: true }));
		await expect(first).toHaveAttribute("aria-selected", "true");
		expect(reads).toHaveLength(0);
		await activate(toggle);
		const summary = page.getByRole("region", { name: "Whole retained Trace" });
		await expect(summary.getByText("9007199254740993")).toBeVisible();
		await expect(summary).toContainText("2 of 8 observations contributed");
		await expect(summary).toContainText(/Output\s*0/);
		await expect(summary).toContainText(/Reported total\s*No report/);
		expect(reads.map((url) => url.search)).toEqual([`?project_id=${id}`]);
		const point = page.getByRole("region", { name: "Observation evidence" });
		await activate(
			point.getByRole("button", { name: "Usage and retained text" }),
		);
		await expect(point).toContainText(/Input\s*2gen_ai.usage.input_tokens/);
		await expect(point).not.toContainText("9007199254740993");
		expect(reads[1]?.searchParams.get("observation_id")).toBe(child.spanId);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await page.route(
			(url) => url.pathname === path && url.search === `?project_id=${id}`,
			async (route) => {
				const response = await route.fetch();
				held.resolve();
				await release.promise;
				await route.fulfill({ response });
			},
			{ times: 1 },
		);
		const refresh = summary.getByRole("button", { name: "Refresh usage" });
		await activate(refresh);
		await held.promise;
		try {
			await expect(summary.getByText(/Loading token usage/)).toBeVisible();
			await expect(refresh).toBeDisabled();
		} finally {
			release.resolve();
		}
		await expect(summary.getByText("9007199254740993")).toBeVisible();
		await expect(first).toHaveAttribute("aria-selected", "true");
		await expect(page.getByTestId("span-row")).toHaveCount(7);
		expect(reads).toHaveLength(3);
		await fits(page.getByRole("main"));
		await capture(
			device === "desktop" ? page.getByTestId("trace-header") : summary,
			`${device}-trace`,
		);
	});

	test(`${device}: compact Observation distinguishes a UTF-8 retention clip from a read-only excerpt`, async ({
		page,
	}) => {
		const { id } = await loginAndSelectE2eProject(page);
		const trace = hex(16);
		// JSON escaping makes the full row exceed the default SSE frame, not the REST limit.
		const row = call(trace, "Synthetic long exchange", Date.now() - 5000, [
			count(input, "0"),
			count(output, "38"),
			count("llm.token_count.completion_details.reasoning", "7"),
			text("input.value", `${"\u0001".repeat(8191)}😀`),
			text("output.value", "\u0002".repeat(4096)),
		]);
		await ingest(page, id, [row]);
		await page.setViewportSize({ width, height });
		await page.goto(`/observability/traces/${trace}`);
		const panel = page.getByTestId("observation-detail");
		await expect(panel).toContainText("Output is a read excerpt");
		const evidence = panel.getByRole("region", {
			name: "Observation evidence",
		});
		await activate(
			evidence.getByRole("button", { name: "Usage and retained text" }),
		);
		await expect(evidence).toContainText(/Input\s*0gen_ai.usage.input_tokens/);
		await expect(evidence).toContainText(
			"Clipped at ingestion · 8195 bytes before · 8191 bytes retained",
		);
		await expect(evidence).toContainText(
			"Not clipped at ingestion · 4096 bytes before · 4096 bytes retained",
		);
		await expect(panel).not.toContainText("😀");
		await expect(
			panel.getByRole("button", {
				name: "External scores for this observation",
			}),
		).toHaveAttribute("aria-expanded", "false");
		await capture(evidence, `${device}-observation`);
		if (device === "phone") {
			await page.setViewportSize({ width: 320, height: 812 });
			await fits(evidence);
			await fits(page.getByRole("main"));
		}
		await activate(
			page.getByRole("button", { name: "Load full trace details" }),
		);
		await expect(panel).not.toContainText("Output is a read excerpt");
		await expect(evidence).toContainText("8191 bytes retained");
	});

	test(`${device}: exact Session window excludes other Projects, case variants and later starts; zero is measured`, async ({
		page,
	}) => {
		const project = await loginAndSelectE2eProject(page);
		const other = await selectProject(
			page,
			"E2E Other Project",
			"e2e-other-project",
		);
		await selectProject(page, project.name, project.slug);
		const label = `Example+${hex(4)}`;
		const ms = Date.now() - 5000;
		const bound = new Date(ms).toISOString();
		const span = (session: string, value: string, at: number) =>
			call(hex(16), "Synthetic conversation", at, [
				text("session.id", session),
				count(input, value),
			]);
		await ingest(page, project.id, [
			span(label, "0", ms),
			span(label.toLowerCase(), "321", ms),
			span(label, "654", ms + 1),
		]);
		await ingest(page, other.id, [span(label, "987", ms)]);
		const requests: URL[] = [];
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (url.pathname === "/v1/session-usage") requests.push(url);
		});
		await page.setViewportSize({ width, height });
		await page.goto("/observability?tab=traces");
		await activate(page.getByRole("button", { name: "Session usage" }));
		const session = page.getByLabel("Exact session ID");
		const read = page.getByRole("button", { name: "Read usage" });
		await session.fill(label);
		await page.getByLabel("From (UTC)").fill(bound);
		await expect(read).toBeDisabled();
		await page.getByLabel("To (UTC)").fill(bound);
		expect(requests).toHaveLength(0);
		await activate(read);
		const window = page.getByRole("region", {
			name: "Retained session window",
		});
		await expect(window).toContainText("1 of 1 observations contributed");
		await expect(window).toContainText(/Input\s*0/);
		await expect(window).not.toContainText("No measurement");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.search).toContain("Example%2B");
		expect(requests[0]?.searchParams.get("project_id")).toBe(project.id);
		expect(page.url()).not.toContain("Example");
		await capture(window, `${device}-session`);
		await session.fill(`${label}-none`);
		await expect(window).not.toContainText("1 of 1 observations contributed");
		await activate(read);
		await expect(window).toContainText("No measurement");
		await page.setViewportSize({ width: 1440, height: 900 });
		await selectProject(page, other.name, other.slug);
		await expect(window).not.toContainText("No measurement");
		await expect(session).toHaveValue("");
		await session.fill(label);
		await page.getByLabel("From (UTC)").fill(bound);
		await page.getByLabel("To (UTC)").fill(bound);
		await read.click();
		await expect(window.getByText("987", { exact: true })).toBeVisible();
		expect(requests).toHaveLength(3);
	});
}
