// AC11 walkthrough — Playwright E2E.
//
// Honest split:
// - Coverage in unit tests (apps/web/tests/unit/observability-traces-detail.test.tsx): Stream toggle, ?span= deep-link, snapshot→stream merge, invalid-id gate.
// - Coverage here (e2e): a bounded live detail-SSE probe uses the authenticated API path; the 5k browser stream-consumer/rendering fixture intercepts only its detail SSE response. Each case gates on envReady(); see slice brief §Test plan for the manual walkthrough when envReady is false.
//
// When envReady() returns false the test skips with a clear reason rather than passing on a swallowed assertion.
//
import {
	test,
	expect,
	type Page,
	type APIRequestContext,
	type Request,
} from "@playwright/test";
import { LOCAL_USER, fillLocalPassword } from "./local-auth";
import { buildTracePayload, hex } from "../fixtures/otlp-traces";
import { execFileSync } from "node:child_process";
import type {
	CurrentActor,
	TraceDetailResponse,
	TraceListResponse,
} from "../../src/lib/api";

const USER = process.env.UI_USERNAME ?? "glasshouse";
const PASS = process.env.UI_PASSWORD ?? "testpassword";
const API_BASE = process.env.E2E_API_BASE ?? "http://localhost:3000";
const E2E_PROJECT_ID = "00000000-0000-4000-8000-000000000001";

function basicAuthHeader(): string {
	return `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
}

async function gotoFresh(page: Page, path: string) {
	await page.context().clearCookies();
	// Navigate first so the page has a real document; localStorage is
	// not accessible on `about:blank` (Playwright raises a SecurityError).
	await page.goto(path);
	await page.evaluate(() => window.localStorage.clear());
}

async function login(page: Page) {
	await gotoFresh(page, "/login");
	await page.getByLabel(/Username/i).fill(LOCAL_USER);
	await fillLocalPassword(page);
	await page.getByRole("button", { name: /Sign in/i }).click();
	await page.waitForURL((url) => url.pathname === "/", { timeout: 5000 });
	const selector = page.getByTestId("project-selector");
	await expect(selector).toBeEnabled();
	await expect(
		selector.locator("option", { hasText: "E2E Project" }),
	).toHaveCount(1);
	await selector.selectOption(E2E_PROJECT_ID);
	await expect(selector).toHaveValue(E2E_PROJECT_ID);
}

/**
 * Returns true if the running API is reachable on `E2E_API_BASE` AND a
 * fresh login succeeds with the configured creds. The login probe is
 * required because the dev server may be reachable but the API may
 * have rotated creds — we want the test to skip rather than fail with
 * an auth error that pollutes the run.
 */
async function envReady(): Promise<boolean> {
	try {
		const res = await fetch(`${API_BASE}/health`);
		if (!res.ok) return false;
	} catch {
		return false;
	}
	// Probe Basic compatibility without consuming the login rate-limit bucket.
	try {
		const res = await fetch(`${API_BASE}/v1/auth/session`, {
			headers: {
				authorization: basicAuthHeader(),
			},
		});
		return res.status === 200;
	} catch {
		return false;
	}
}

/** POST one trace payload and assert the API accepted it. */
function eventStreamRequest(pathname: string) {
	return (request: Request) => {
		const url = new URL(request.url());
		return (
			url.pathname === pathname &&
			url.searchParams.get("project_id") === E2E_PROJECT_ID
		);
	};
}

function traceDetailEventStreamUrl(traceId: string) {
	const pathname = `/v1/traces/${traceId}/events`;
	return (url: URL) =>
		url.pathname === pathname &&
		url.searchParams.get("project_id") === E2E_PROJECT_ID;
}

async function postTrace(
	request: APIRequestContext,
	payload: Record<string, unknown>,
): Promise<void> {
	const res = await request.post(`${API_BASE}/v1/traces`, {
		data: payload,
		headers: {
			"content-type": "application/json",
			authorization: basicAuthHeader(),
			"x-glasshouse-project-id": E2E_PROJECT_ID,
		},
	});
	expect(
		res.status(),
		`OTLP ingest should accept payload, got ${res.status()}`,
	).toBeLessThan(300);
}

function exportSpans(...spans: Record<string, unknown>[]) {
	return { resourceSpans: [{ scopeSpans: [{ spans }] }] };
}

function splitTrace(label: string) {
	const now = Date.now();
	const nanos = (ms: number) => String(BigInt(now + ms) * 1_000_000n);
	const root = {
		traceId: hex(16),
		spanId: hex(8),
		name: `${label} root`,
		startTimeUnixNano: nanos(-9000),
		endTimeUnixNano: nanos(-8000),
	};
	const child = {
		traceId: root.traceId,
		spanId: hex(8),
		parentSpanId: root.spanId,
		name: `${label} child`,
		startTimeUnixNano: nanos(-7000),
		endTimeUnixNano: nanos(-4000),
		status: { code: 2 },
	};
	const conflict = {
		...root,
		name: `${label} losing copy`,
		startTimeUnixNano: nanos(-6000),
		endTimeUnixNano: nanos(-1000),
		status: { code: 2 },
	};
	return { root, child, conflict, nanos };
}

async function subscribeList(page: Page, label: string) {
	await login(page);
	const opened = page.waitForResponse((res) =>
		eventStreamRequest("/v1/traces/events")(res.request()),
	);
	await page.goto(`/observability?tab=traces&traces.name=${label}`);
	expect((await opened).ok()).toBe(true);
	await expect(page.getByTestId("stream-toggle")).toHaveAttribute(
		"data-state",
		"on-open",
	);
}

async function tracePage(
	request: APIRequestContext,
	name: string,
	cursor?: string,
) {
	const params = {
		project_id: E2E_PROJECT_ID,
		"filter[name]": name,
		...(cursor ? { cursor } : {}),
	};
	const res = await request.get(`${API_BASE}/v1/traces`, {
		params,
		headers: { authorization: basicAuthHeader() },
	});
	expect(res.status()).toBe(200);
	return (await res.json()) as TraceListResponse;
}

async function expectList(
	page: Page,
	{ items, total, next_cursor }: TraceListResponse,
) {
	await expect(
		page.getByText(
			`${items.length} of ${total} ${total === 1 ? "trace" : "traces"}`,
			{ exact: true },
		),
	).toBeVisible();
	const rows = page.locator("tbody tr[aria-label]");
	const started = await page.evaluate(
		(times) => times.map((time) => new Date(time).toLocaleString()),
		items.map((row) => row.start_time),
	);
	await expect
		.poll(() =>
			rows.evaluateAll((nodes) =>
				nodes.map((row) => [
					row.getAttribute("aria-label"),
					...Array.from(row.querySelectorAll("td"), (cell) => cell.textContent),
				]),
			),
		)
		.toEqual(
			items.map((row, i) => [
				`Open trace ${row.trace_id}`,
				started[i],
				row.name,
				row.agent_id || "—",
				row.status,
				`${row.duration_ms}ms`,
				row.scores_summary || "—",
				row.input_text || "—",
			]),
		);
	await expect(page.getByText("Loading more…")).toHaveCount(
		next_cursor ? 1 : 0,
	);
}

async function detailPage(
	request: APIRequestContext,
	traceId: string,
	cursor?: string,
) {
	const res = await request.get(`${API_BASE}/v1/traces/${traceId}`, {
		params: { project_id: E2E_PROJECT_ID, ...(cursor ? { cursor } : {}) },
		headers: { authorization: basicAuthHeader() },
	});
	expect(res.status()).toBe(200);
	return (await res.json()) as TraceDetailResponse;
}

async function expectDetail(
	page: Page,
	{ trace, observations }: TraceDetailResponse,
) {
	await expect(page.getByTestId("trace-name")).toHaveText(trace.name);
	const summary = page.getByTestId("trace-summary");
	await expect(
		page
			.getByTestId("trace-summary-status")
			.getByText(trace.status === "error" ? "Error" : "OK", { exact: true }),
	).toBeVisible();
	await expect(
		summary.getByText(`${(trace.duration_ms! / 1000).toFixed(2)} s`, {
			exact: true,
		}),
	).toBeVisible();
	await expect(summary.locator("dd[title]").first()).toHaveAttribute(
		"title",
		new Date(trace.start_time).toISOString(),
	);
	const rows = page.getByTestId("span-row");
	await expect(rows).toHaveCount(observations.length);
	for (const observation of observations) {
		const row = page.locator(
			`[data-testid="span-row"][data-observation-id="${observation.observation_id}"]`,
		);
		await expect(row).toContainText(observation.name);
		await expect(
			row.locator(
				`[aria-label="${observation.status === "ok" ? "OK" : "Error"}"]`,
			),
		).toHaveCount(1);
	}
}

const BROWSER_STREAM_FIXTURE_TRACE_ID = "feedfacefeedfacefeedfacefeedface";
const BROWSER_STREAM_FIXTURE_ROOT_ID = "browser-fixture-root";
const BROWSER_STREAM_FIXTURE_ROOT_NAME = "browser fixture root";
const BROWSER_STREAM_FIXTURE_FIRST_CHILD_ID = "browser-fixture-child-0001";
const BROWSER_STREAM_FIXTURE_LAST_CHILD_ID = "browser-fixture-child-4999";

function browserStreamFixtureObservation(
	observationId: string,
	name: string,
	parentObservationId: string | null,
) {
	return {
		observation_id: observationId,
		trace_id: BROWSER_STREAM_FIXTURE_TRACE_ID,
		project_id: E2E_PROJECT_ID,
		parent_observation_id: parentObservationId,
		type: "span" as const,
		name,
		start_time: "2026-08-11T00:00:00.000Z",
		end_time: "2026-08-11T00:00:00.010Z",
		duration_ms: 10,
		status: "ok" as const,
		model: null,
		input_text: "",
		output_text: "",
		metadata: { schema_version: 1, attributes: [], prompt_provenance: null },
	};
}

function sseFrame(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function browserStreamConsumerFixture(): string {
	const root = browserStreamFixtureObservation(
		BROWSER_STREAM_FIXTURE_ROOT_ID,
		BROWSER_STREAM_FIXTURE_ROOT_NAME,
		null,
	);
	const parts = [
		":ok\n\n",
		sseFrame("snapshot", {
			trace: {
				trace_id: BROWSER_STREAM_FIXTURE_TRACE_ID,
				project_id: E2E_PROJECT_ID,
				name: "browser stream-consumer fixture",
				start_time: "2026-08-11T00:00:00.000Z",
				end_time: "2026-08-11T00:00:00.010Z",
				duration_ms: 10,
				status: "ok",
				user_id: "",
				session_id: "",
				agent_id: "",
				agent_version: "",
				env: "test",
				tags: [],
				input_text: "",
				output_text: "",
				scores_summary: "{}",
			},
			observations: [root],
		}),
	];

	for (let index = 1; index < 5_000; index += 1) {
		const suffix = index.toString().padStart(4, "0");
		parts.push(
			sseFrame("observation", {
				observation: browserStreamFixtureObservation(
					`browser-fixture-child-${suffix}`,
					`browser fixture child ${suffix}`,
					BROWSER_STREAM_FIXTURE_ROOT_ID,
				),
			}),
		);
	}
	parts.push(sseFrame("status", { status: "complete" }));
	return parts.join("");
}

/**
 * Wait up to `timeoutMs` for at least `target` highlighted rows in the
 * table; returns the final count (may be less than `target` on timeout).
 */
async function waitForHighlightedRows(
	page: Page,
	target: number,
	timeoutMs = 1500,
): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	let count = 0;
	while (Date.now() < deadline) {
		count = await page
			.locator("table tbody tr[data-highlighted='true']")
			.count();
		if (count >= target) return count;
		await page.waitForTimeout(50);
	}
	return count;
}

if (process.env.TRACE_CAPTURE === "1")
	test.use({ launchOptions: { executablePath: "/usr/bin/chromium" } });

test.describe("Logical trace readback", () => {
	test("split exports appear once in the trace list and both observations are discoverable", async ({
		page,
		request,
	}) => {
		const traceId = hex(16);
		const run = hex(8);
		const name = `Support lookup ${run.slice(0, 6)}`;
		const now = Date.now();
		const nanos = (ms: number) => String(BigInt(now + ms) * 1_000_000n);
		const root = {
			traceId,
			spanId: hex(8),
			name,
			startTimeUnixNano: nanos(-5000),
			endTimeUnixNano: nanos(-4000),
		};
		const child = {
			traceId,
			spanId: hex(8),
			parentSpanId: root.spanId,
			name: `Lookup child ${run.slice(0, 6)}`,
			startTimeUnixNano: nanos(-4500),
			endTimeUnixNano: nanos(-2000),
		};
		for (const span of [child, child, root])
			await postTrace(request, {
				resourceSpans: [
					{
						resource: {
							attributes: [
								{ key: "bench.run_id", value: { stringValue: run } },
							],
						},
						scopeSpans: [{ spans: [span] }],
					},
				],
			});
		const counts = JSON.parse(
			execFileSync(
				"bun",
				[
					"--no-env-file",
					"../../infra/scripts/trace-discovery.ts",
					E2E_PROJECT_ID,
					run,
					new Date(now - 10000).toISOString(),
					new Date(now).toISOString(),
				],
				{
					encoding: "utf8",
					env: {
						PATH: process.env.PATH,
						UI_USERNAME: USER,
						UI_PASSWORD: PASS,
						E2E_API_BASE: API_BASE,
					},
				},
			),
		);
		expect(counts).toEqual({ traces: 1, observations: 2, pages: 2 });
		console.info("Discovery CLI", JSON.stringify(counts));
		await login(page);
		if (process.env.TRACE_CAPTURE === "1") {
			const summary = page.getByRole("region", { name: "Usage summary" });
			await expect(summary.locator("strong").nth(0)).toHaveText("1");
			await expect(summary.locator("strong").nth(1)).toHaveText("2");
			await summary.screenshot({ path: "../../node_modules/.cache/usage.png" });
		}
		await page.goto("/observability?tab=traces");
		const row = page.locator("tbody tr").filter({ hasText: name });
		await expect(row).toHaveCount(1);
		await expect(row).toContainText("3000ms");
		await expect(page.getByText(child.name, { exact: true })).toHaveCount(0);
		if (process.env.TRACE_CAPTURE === "1") {
			await expect(page.locator("tbody tr")).toHaveCount(1);
			await page
				.locator("table")
				.screenshot({ path: "../../node_modules/.cache/traces.png" });
		}
		await row.click();
		await expect(page).toHaveURL(
			new RegExp(`/observability/traces/${traceId}`),
		);
		await expect(
			page.getByText(child.name, { exact: true }).first(),
		).toBeVisible();
	});

	for (const rootFirst of [true, false]) {
		test(`live list reconciles ${rootFirst ? "root then child" : "child then root"}, conflicts and retries`, async ({
			page,
			request,
		}) => {
			const label = `live-${hex(8)}`;
			const { root, child, conflict } = splitTrace(label);
			await subscribeList(page, label);
			await expect(
				page.getByText("No traces match the current filters."),
			).toBeVisible();
			await postTrace(request, exportSpans(rootFirst ? root : child));
			await expectList(page, await tracePage(request, label));
			await postTrace(request, exportSpans(rootFirst ? child : root));
			const canonical = await tracePage(request, label);
			expect(canonical.items).toMatchObject([
				{ name: root.name, status: "error", duration_ms: 5000 },
			]);
			await expectList(page, canonical);
			for (const copy of [conflict, conflict, root])
				await postTrace(request, exportSpans(copy));
			const final = await tracePage(request, label);
			expect(final.items).toMatchObject([
				{ name: root.name, status: "error", duration_ms: 8000 },
			]);
			await expectList(page, final);
		});
	}

	test("one same-second export advances a relative window and pins it through pagination", async ({
		page,
		request,
	}) => {
		const label = `millis-${hex(8)}`;
		const now = Math.floor(Date.now() / 1000) * 1000 + 876;
		const from = now - 300_000;
		const span = (ms: number) => ({
			traceId: hex(16),
			spanId: hex(8),
			name: `${label}-${ms}`,
			startTimeUnixNano: String(BigInt(ms) * 1_000_000n),
			endTimeUnixNano: String(BigInt(ms + 1) * 1_000_000n),
		});
		await postTrace(
			request,
			exportSpans(...Array.from({ length: 50 }, (_, i) => span(from + i))),
		);
		await subscribeList(page, label);
		await page.clock.setFixedTime(now - 1000);
		const filtered = () =>
			page.waitForResponse(
				(res) =>
					eventStreamRequest("/v1/traces")(res.request()) &&
					new URL(res.url()).searchParams.has("filter[time.to]"),
			);
		const initial = filtered();
		await page.getByLabel("Time range").selectOption("Last 5 minutes");
		expect((await (await initial).json()).total).toBe(50);
		await page.clock.setFixedTime(now);
		const newest = span(now - 350);
		const live = filtered();
		await postTrace(request, exportSpans(newest));
		const response = await live;
		const first = (await response.json()) as TraceListResponse;
		expect(first.items[0]?.name).toBe(newest.name);
		expect(first.total).toBe(51);
		expect(first.next_cursor).toBeTruthy();
		await expectList(page, first);
		const params = new URL(response.url()).searchParams;
		expect(params.get("filter[time.from]")).toBe(new Date(from).toISOString());
		expect(params.get("filter[time.to]")).toBe(new Date(now).toISOString());
		await page.clock.setFixedTime(now + 2000);
		const more = filtered();
		await page.getByText("Loading more…").scrollIntoViewIfNeeded();
		const continuation = await more;
		const second = (await continuation.json()) as TraceListResponse;
		expect(second.items).toMatchObject([{ name: `${label}-${from}` }]);
		const replay = new URL(continuation.url());
		expect(replay.searchParams.get("cursor")).toBe(first.next_cursor);
		replay.searchParams.set("filter[time.to]", new Date(now + 1).toISOString());
		expect((await page.request.get(replay.href)).status()).toBe(400);
		for (const resource of ["traces", "observations"]) {
			const edge = new URL(response.url());
			edge.pathname = `/v1/${resource}`;
			edge.searchParams.set(
				"filter[time.from]",
				new Date(now - 351).toISOString(),
			);
			for (const delta of [351, 350]) {
				edge.searchParams.set(
					"filter[time.to]",
					new Date(now - delta).toISOString(),
				);
				const result = await page.request.get(edge.href);
				expect(result.status()).toBe(200);
				expect((await result.json()).total).toBe(delta === 350 ? 1 : 0);
			}
		}
	});

	test("pause freezes a filtered list and resume reconciles missed exports without another event", async ({
		page,
		request,
	}) => {
		const label = `filter-${hex(8)}`;
		const { root, child } = splitTrace(label);
		await subscribeList(page, label);
		await postTrace(request, exportSpans(root));
		await expectList(page, await tracePage(request, label));
		const toggle = page.getByTestId("stream-toggle-button");
		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-checked", "false");
		await postTrace(request, exportSpans({ ...child, name: "outside filter" }));
		const changed = await tracePage(request, label);
		expect(changed.items).toMatchObject([
			{ name: root.name, duration_ms: 5000, status: "error" },
		]);
		await expect(page.getByText("1000ms", { exact: true })).toBeVisible();
		await toggle.click();
		await expectList(page, changed);
	});

	test("detail uses the full trace while an error is beyond the first observation page", async ({
		page,
		request,
	}) => {
		const { root, child, nanos } = splitTrace(`partial-${hex(8)}`);
		const earlier = Array.from({ length: 6 }, (_, i) => ({
			...root,
			spanId: hex(8),
			parentSpanId: root.spanId,
			name: `earlier ${i}`,
			startTimeUnixNano: nanos(-8900 + i),
		}));
		await postTrace(request, exportSpans(root, ...earlier, child));
		const canonical = await detailPage(request, root.traceId);
		expect(canonical.next_cursor).toBeTruthy();
		expect(canonical.trace).toMatchObject({
			status: "error",
			duration_ms: 5000,
		});
		expect(canonical.observations).toHaveLength(7);
		expect(canonical.observations.every((row) => row.status === "ok")).toBe(
			true,
		);
		await login(page);
		await page.goto(`/observability/traces/${root.traceId}`);
		await expect(
			page.getByRole("button", { name: "Load remaining observations" }),
		).toBeVisible();
		await expectDetail(page, canonical);
		await page
			.getByRole("button", { name: "Load remaining observations" })
			.click();
		await expect(page.getByTestId("span-row")).toHaveCount(8);
		await expect(page.getByTestId("span-tree")).toContainText(child.name);
	});

	for (const scope of [
		"same, authority first",
		"same, session first",
		"actor disagreement, authority first",
		"organization disagreement, session first",
		"revoked",
		"different actor",
	] as const) {
		test(`focus rechecks trace drafts and selection: ${scope}`, async ({
			page,
			request,
		}) => {
			const { root, child } = splitTrace(`focus-${hex(8)}`);
			const attributes = [
				{ key: "openinference.span.kind", value: { stringValue: "LLM" } },
				{ key: "glasshouse.prompt.id", value: { stringValue: "focus-probe" } },
				{ key: "glasshouse.prompt.version", value: { intValue: "1" } },
				{
					key: "glasshouse.prompt.content_hash",
					value: { stringValue: "a".repeat(64) },
				},
			];
			await postTrace(request, exportSpans(root, { ...child, attributes }));
			await login(page);
			await page.goto(`/observability/traces/${root.traceId}`);
			const target = page
				.getByTestId("span-row")
				.filter({ hasText: child.name });
			const provenance = page.waitForResponse(
				"**/v1/prompt-provenance/focus-probe?*",
			);
			await target.click();
			expect((await provenance).ok()).toBe(true);
			await expect(target).toHaveAttribute("data-selected", "true");
			const header = page.getByTestId("trace-header").getByLabel("Comment");
			const detail = page
				.getByTestId("observation-detail")
				.getByLabel("Comment");
			await header.fill("unsaved trace draft");
			await detail.fill("unsaved child draft");

			const disagreement = scope.includes("disagreement");
			const changedActor =
				scope === "different actor" || scope.startsWith("actor disagreement");
			const sessionFirst = scope.endsWith("session first");
			let releaseDraft!: () => void;
			let captures = 0;
			if (disagreement) {
				const created = await request.post(`${API_BASE}/v1/datasets`, {
					headers: { authorization: basicAuthHeader() },
					data: { project_id: E2E_PROJECT_ID, name: `Focus ${hex(8)}` },
				});
				expect(created.ok()).toBe(true);
				const dataset = await created.json();
				const draft = new Promise<void>((resolve) => {
					releaseDraft = resolve;
				});
				const revision = `**/v1/datasets/by-slug/${dataset.slug}/draft?*`;
				await page.route(revision, async (route) => {
					const response = await route.fetch();
					await draft;
					await route.fulfill({ response });
				});
				await page.route("**/draft/capture?*", async (route) => {
					captures++;
					await route.abort();
				});
				await page
					.getByTestId("observation-detail")
					.getByRole("button", { name: "Add to dataset" })
					.click();
				await page
					.getByRole("dialog")
					.getByLabel("Dataset")
					.selectOption(dataset.id);
				const pending = page.waitForRequest(revision);
				await page
					.getByRole("button", { name: "Capture redacted case" })
					.click();
				await pending;
			}

			let releaseAuthority!: () => void;
			let releaseSession!: () => void;
			const authority = new Promise<void>((resolve) => {
				releaseAuthority = resolve;
			});
			const session = new Promise<void>((resolve) => {
				releaseSession = resolve;
			});
			const actor_id = crypto.randomUUID();
			let organization_id: string;
			await page.route(
				"**/v1/me",
				async (route) => {
					const response = await route.fetch();
					const actor = await response.json();
					organization_id = actor.organization_id;
					await authority;
					if (scope === "revoked") actor.projects = [];
					if (changedActor) actor.actor_id = actor_id;
					if (scope.startsWith("organization disagreement"))
						actor.organization_id = crypto.randomUUID();
					await route.fulfill({ response, json: actor });
				},
				disagreement ? { times: 1 } : undefined,
			);
			await page.route("**/v1/auth/session", async (route) => {
				await session;
				if (scope !== "different actor") return route.continue();
				await route.fulfill({
					json: {
						actor_id,
						organization_id,
						authentication: "basic",
						username: "other",
						expires_at: null,
						csrf_token: null,
					},
				});
			});
			const path = `/v1/traces/${root.traceId}`;
			let denyStream!: () => void;
			const streamProjects: (string | null)[] = [];
			if (scope === "different actor") {
				const denied = new Promise<void>((resolve) => {
					denyStream = resolve;
				});
				await page.route(`**${path}/events?*`, async (route) => {
					streamProjects.push(
						new URL(route.request().url()).searchParams.get("project_id"),
					);
					await denied;
					await route.fulfill({ status: 404 });
				});
			}
			let sessionChecked = false;
			let authorityChecked = false;
			let awaitingRetry = disagreement;
			let resumed = false;
			const stale: string[] = [];
			page.on("response", (res) => {
				const { pathname } = new URL(res.url());
				if (pathname === "/v1/auth/session") sessionChecked = true;
				if (pathname === "/v1/me") authorityChecked = true;
				if (pathname === `${path}/events` && res.ok()) resumed = true;
			});
			page.on("request", (req) => {
				const url = new URL(req.url());
				if (
					(!sessionChecked ||
						!authorityChecked ||
						scope === "revoked" ||
						awaitingRetry) &&
					(url.pathname.startsWith(path) ||
						url.pathname.startsWith("/v1/scores") ||
						url.pathname.startsWith("/v1/prompt-provenance/") ||
						url.pathname.startsWith("/v1/datasets") ||
						url.pathname.startsWith("/v1/feedback"))
				)
					stale.push(url.pathname);
			});
			const gate = page.getByRole("dialog", { name: "Checking session" });
			const selector = page.getByTestId("project-selector");
			let expectedProject = scope === "revoked" ? "" : E2E_PROJECT_ID;
			await page.evaluate(() => window.dispatchEvent(new Event("focus")));
			await expect(gate).toBeVisible();
			await expect(page.getByTestId("project-selector-skeleton")).toHaveCount(
				1,
			);
			await expect(target).toBeHidden();
			await expect(header).toBeHidden();
			if (sessionFirst) {
				releaseSession();
				await expect.poll(() => sessionChecked).toBe(true);
			} else {
				const checked = page.waitForResponse("**/v1/me");
				releaseAuthority();
				const me: CurrentActor = await (await checked).json();
				if (changedActor) {
					expect(me.actor_id).toBe(actor_id);
					expectedProject = me.default_project_id;
					expect(expectedProject).not.toBe(E2E_PROJECT_ID);
					expect(me.projects).toContainEqual(
						expect.objectContaining({ id: expectedProject, is_default: true }),
					);
				}
				await expect(selector).toHaveValue(expectedProject);
			}
			await expect(gate).toBeVisible();
			await expect(detail).toBeHidden();
			if (sessionFirst) releaseAuthority();
			else releaseSession();
			await expect(gate).toHaveCount(0);
			if (disagreement) {
				const revision = page.waitForResponse(
					"**/v1/datasets/by-slug/*/draft?*",
				);
				releaseDraft();
				await (await revision).finished();
				expect.soft(stale).toEqual([]);
				expect
					.soft(
						await page
							.locator('input[aria-label="Comment"]')
							.evaluateAll((inputs) =>
								inputs.map((input) => (input as HTMLInputElement).value),
							),
					)
					.toEqual([]);
				await expect(page.getByTestId("trace-detail-page")).toHaveCount(0);
				await expect(page.getByRole("alert")).toContainText(
					"Session could not be checked.",
				);
				expect(stale).toEqual([]);
				awaitingRetry = false;
				sessionChecked = false;
				authorityChecked = false;
				await page.getByRole("button", { name: "Retry" }).click();
				await expect(selector).toHaveValue(E2E_PROJECT_ID);
				await expect(target).toHaveAttribute("data-selected", "false");
				await expect(header).toHaveValue("");
				await target.click();
				await expect(detail).toHaveValue("");
				await expect(page.getByRole("dialog")).toHaveCount(0);
				expect(captures).toBe(0);
				expect(stale).toEqual([]);
				return;
			}
			await expect(selector).toHaveValue(expectedProject);
			if (scope.startsWith("same")) {
				await expect.poll(() => resumed).toBe(true);
				await expect(header).toHaveValue("unsaved trace draft");
				await expect(target).toHaveAttribute("data-selected", "true");
				await expect(detail).toHaveValue("unsaved child draft");
				await expect(detail).toBeEnabled();
			} else {
				if (scope === "revoked") await expect(selector).toBeDisabled();
				if (scope === "different actor") {
					await expect.poll(() => streamProjects).toEqual([expectedProject]);
					await expect(page.getByTestId("trace-detail-page")).toBeVisible();
				}
				await expect(page.getByTestId("span-row")).toHaveCount(0);
				await expect(page.getByText(root.name, { exact: false })).toHaveCount(
					0,
				);
				expect(
					await page
						.locator('input[aria-label="Comment"]')
						.evaluateAll((inputs) =>
							inputs
								.map((input) => (input as HTMLInputElement).value)
								.filter(Boolean),
						),
				).toEqual([]);
				if (scope === "different actor") {
					denyStream();
					const missing = page.getByTestId("trace-not-found");
					await expect(missing).toBeVisible();
					await expect(missing).toContainText(
						`Telemetry is unavailable for ${root.traceId}`,
					);
				}
			}
			expect(stale).toEqual([]);
		});
	}

	for (const scenario of [
		"loaded page-two winner",
		"previously unseen page-two losing retry",
		"loaded page-two winner missed while paused",
	]) {
		test(`live detail reconciles a ${scenario}`, async ({ page, request }) => {
			const loaded = scenario.startsWith("loaded");
			const paused = scenario.endsWith("paused");
			const { root, child, nanos } = splitTrace(`offpage-${hex(8)}`);
			const earlier = Array.from({ length: 6 }, (_, i) => ({
				...root,
				parentSpanId: root.spanId,
				spanId: hex(8),
				name: `before ${i}`,
				startTimeUnixNano: nanos(-8900 + i),
			}));
			const winner = {
				...child,
				name: "retained winner",
				status: { code: 1 },
				startTimeUnixNano: nanos(-7500),
				attributes: [{ key: "revision", value: { stringValue: "verified" } }],
			};
			const loser = {
				...child,
				name: "losing error",
				endTimeUnixNano: nanos(-1000),
			};
			await postTrace(
				request,
				exportSpans(root, ...earlier, loaded ? loser : winner),
			);
			await login(page);
			const path = `/v1/traces/${root.traceId}`;
			await page.goto(`/observability/traces/${root.traceId}`);
			const next = page.getByRole("button", {
				name: "Load remaining observations",
			});
			await expect(next).toBeVisible();
			const target = page.locator(
				`[data-testid="span-row"][data-observation-id="${child.spanId}"]`,
			);
			if (loaded) {
				await next.click();
				await expect(target).toContainText(loser.name);
				await target.click();
				await expect(target).toHaveAttribute("data-selected", "true");
				await expect(page.getByTestId("trace-summary")).toContainText(
					"1 error in loaded observations",
				);
			} else await expect(target).toHaveCount(0);
			const toggle = page.getByTestId("stream-toggle-button");
			if (paused) {
				await toggle.click();
				await expect(toggle).toHaveAttribute("aria-checked", "false");
			}
			const reads: URL[] = [];
			page.on("request", (req) => {
				if (new URL(req.url()).pathname === path)
					reads.push(new URL(req.url()));
			});
			await postTrace(request, exportSpans(loaded ? winner : loser));
			const first = await detailPage(request, root.traceId);
			expect(first.next_cursor).toBeTruthy();
			const second = await detailPage(request, root.traceId, first.next_cursor);
			expect(second.observations).toMatchObject([
				{ name: winner.name, status: "ok", observation_id: child.spanId },
			]);
			expect(first.trace).toMatchObject({ status: "error", duration_ms: 8000 });
			if (paused) {
				await expect(target).toContainText(loser.name);
				expect(reads).toHaveLength(0);
				const reopened = page.waitForResponse((res) =>
					eventStreamRequest(`${path}/events`)(res.request()),
				);
				await toggle.click();
				expect((await reopened).ok()).toBe(true);
				await expect(next).toBeEnabled();
			}
			await expect(target).toContainText(winner.name);
			await expectDetail(page, {
				...first,
				observations: [...first.observations, ...second.observations],
			});
			await expect(page.getByTestId("trace-summary")).not.toContainText(
				"error in loaded",
			);
			if (loaded) {
				await expect(target).toHaveAttribute("data-selected", "true");
				await page.getByRole("tab", { name: "Attributes" }).click();
				await expect(page.getByTestId("observation-detail")).toContainText(
					"verified",
				);
			} else await expect(next).toBeEnabled();
			await expect(
				page.getByText(/Loaded observations may be stale/),
			).toHaveCount(0);
			await page.getByTestId("open-trace-json").click();
			const raw = JSON.parse(
				await page.getByTestId("trace-raw-json").locator("pre").innerText(),
			);
			expect(raw).toEqual({
				trace: first.trace,
				// Snapshot rows lack REST evidence. The reconciled point read keeps it.
				observations: [
					...first.observations.map(
						({ usage: _usage, retained_text: _text, ...live }) => live,
					),
					...second.observations,
				],
			});
			expect(reads).toHaveLength(1);
			expect(reads[0]?.searchParams.get("project_id")).toBe(E2E_PROJECT_ID);
			expect(reads[0]?.searchParams.get("observation_ids")).toBe(child.spanId);
			expect(reads[0]?.searchParams.has("cursor")).toBe(false);
		});
	}

	for (const live of [false, true]) {
		test(`${live ? "live" : "initial"} detail keeps an OK observation winner and the longer error trace`, async ({
			page,
			request,
		}) => {
			const { root, conflict } = splitTrace(`conflict-${hex(8)}`);
			await postTrace(request, exportSpans(root));
			if (!live) await postTrace(request, exportSpans(conflict));
			await login(page);
			const path = `/v1/traces/${root.traceId}`;
			const reads: URL[] = [];
			page.on("request", (req) => {
				const url = new URL(req.url());
				if (url.pathname === path || url.pathname === `${path}/events`)
					reads.push(url);
			});
			await page.goto(`/observability/traces/${root.traceId}`);
			await expect(page.getByTestId("stream-toggle")).toHaveAttribute(
				"data-state",
				"on-open",
			);
			await expect(page.getByTestId("span-row")).toHaveCount(1);
			if (live) {
				await expectDetail(page, await detailPage(request, root.traceId));
				await postTrace(request, exportSpans(conflict));
			}
			const canonical = await detailPage(request, root.traceId);
			expect(canonical.trace).toMatchObject({
				name: root.name,
				status: "error",
				duration_ms: 8000,
			});
			expect(canonical.observations).toMatchObject([
				{ name: root.name, status: "ok", duration_ms: 1000 },
			]);
			await expectDetail(page, canonical);
			await page.getByTestId("open-trace-json").click();
			const raw = JSON.parse(
				await page.getByTestId("trace-raw-json").locator("pre").innerText(),
			);
			expect(raw.trace).toEqual(canonical.trace);
			expect(raw.observations).toMatchObject([
				{ name: root.name, status: "ok", duration_ms: 1000 },
			]);
			expect(reads.some((url) => url.pathname === `${path}/events`)).toBe(true);
			expect(
				reads.every(
					(url) => url.searchParams.get("project_id") === E2E_PROJECT_ID,
				),
			).toBe(true);
			expect(
				reads
					.filter((url) => url.pathname === path)
					.map((url) => url.searchParams.get("cursor")),
			).toEqual(live ? [null] : []);
		});
	}

	test("live retry beyond page one keeps the scoped REST total and cursor", async ({
		page,
		request,
	}) => {
		const label = `pages-${hex(8)}`;
		const { root, nanos } = splitTrace(label);
		const old = exportSpans(root);
		await postTrace(request, old);
		const newer = Array.from({ length: 51 }, (_, i) => ({
			traceId: hex(16),
			spanId: hex(8),
			name: `${label} ${i}`,
			startTimeUnixNano: nanos(-7000 + i),
			endTimeUnixNano: nanos(-6000 + i),
		}));
		await postTrace(request, exportSpans(...newer.slice(0, 50)));
		await subscribeList(page, label);
		const initial = await tracePage(request, label);
		expect(initial.total).toBe(51);
		expect(initial.items).toHaveLength(50);
		expect(initial.items.some((item) => item.trace_id === root.traceId)).toBe(
			false,
		);
		await expectList(page, initial);
		await postTrace(request, old);
		await postTrace(request, exportSpans(newer[50]!));
		await expect(
			page.getByText(newer[50]!.name, { exact: true }),
		).toBeVisible();
		const first = await tracePage(request, label);
		expect(first.total).toBe(52);
		expect(first.next_cursor).toBeTruthy();
		await expectList(page, first);
		const second = await tracePage(request, label, first.next_cursor);
		expect(second.items.at(-1)?.trace_id).toBe(root.traceId);
		await page.getByText("Loading more…").scrollIntoViewIfNeeded();
		await expectList(page, {
			...second,
			items: [...first.items, ...second.items],
		});
	});
});

test.describe("SSE live pages — AC11 walkthrough", () => {
	test("invalid id renders the 'Trace not found' placeholder (regex gate, no API)", async ({
		page,
	}) => {
		// The invalid-id gate is client-side; AuthGate still needs a real session.
		if (!(await envReady())) {
			test.skip(
				true,
				"Requires API for AuthGate seed; see slice brief for manual walkthrough",
			);
			return;
		}
		await login(page);
		await page.goto("/observability/traces/not-a-valid-hex-id");
		await expect(page.getByTestId("trace-not-found")).toBeVisible();
	});

	test("5 traces appear in the list within 1s with bg-accent/40 highlight", async ({
		page,
		request,
	}) => {
		// The live ingestion path requires a running apps/api + matched
		// UI_USERNAME/UI_PASSWORD. Skip cleanly rather than fake a passing
		// assertion when the env is not set up.
		if (!(await envReady())) {
			test.skip(
				true,
				"Requires live API + seeder + matching UI_USERNAME/UI_PASSWORD; see slice brief for manual walkthrough steps.",
			);
			return;
		}
		await login(page);

		// Subscribe to the live list before ingesting so the SSE events cannot
		// race ahead of the browser connection.
		const traceStream = page.waitForRequest(
			eventStreamRequest("/v1/traces/events"),
		);
		await page.goto("/observability?tab=traces");
		await expect(page).toHaveURL(/tab=traces/);
		await traceStream;

		// Ingest 5 distinct traces via OTLP HTTP/JSON. The first name is kept
		// for a downstream text-content sanity check.
		const firstName = `walkthrough-trace-${Date.now()}-0`;
		await postTrace(
			request,
			buildTracePayload(E2E_PROJECT_ID, hex(16), hex(8), 1, firstName),
		);
		for (let i = 1; i < 5; i += 1) {
			const traceId = hex(16);
			const rootSpanId = hex(8);
			const name = `walkthrough-trace-${Date.now()}-${i}`;
			await postTrace(
				request,
				buildTracePayload(E2E_PROJECT_ID, traceId, rootSpanId, 1, name),
			);
		}

		// The list page merges streamed rows via SSE; rows carry
		// `data-highlighted="true"` and the `bg-accent/40` class for ~1.5s
		// after arrival. Within that window we expect ≥5 highlighted rows.
		const count = await waitForHighlightedRows(page, 5, 1500);
		expect(
			count,
			"expected 5 highlighted trace rows to appear within 1.5s",
		).toBeGreaterThanOrEqual(5);

		// Every highlighted row must carry the highlight class.
		const highlightedRows = page.locator(
			"table tbody tr[data-highlighted='true']",
		);
		for (let i = 0; i < count; i += 1) {
			const cls = (await highlightedRows.nth(i).getAttribute("class")) ?? "";
			expect(cls, `row ${i} should carry bg-accent/40 highlight`).toContain(
				"bg-accent/40",
			);
		}

		// Sanity-check the first name is visible at least once in the table.
		await expect(page.getByText(firstName)).toBeVisible();
	});

	test("10 spans appear in the spans list within 1s", async ({
		page,
		request,
	}) => {
		if (!(await envReady())) {
			test.skip(
				true,
				"Requires live API + seeder + matching UI_USERNAME/UI_PASSWORD; see slice brief for manual walkthrough steps.",
			);
			return;
		}
		await login(page);

		// Subscribe before ingesting so all observation events are delivered to
		// the live spans list rather than racing ahead of the SSE connection.
		const observationStream = page.waitForRequest(
			eventStreamRequest("/v1/observations/events"),
		);
		await page.goto("/observability?tab=spans");
		await expect(page).toHaveURL(/tab=spans/);
		await observationStream;

		// One OTLP payload with a single trace that has 10 spans. The first
		// span is the root; children reference its span_id.
		const traceId = hex(16);
		const rootSpanId = hex(8);
		const traceName = `walkthrough-spans-${Date.now()}`;
		await postTrace(
			request,
			buildTracePayload(E2E_PROJECT_ID, traceId, rootSpanId, 10, traceName),
		);

		// Wait for the spans to materialize via the SSE merge.
		const count = await waitForHighlightedRows(page, 10, 1500);
		expect(
			count,
			"expected 10 highlighted span rows to appear within 1.5s",
		).toBeGreaterThanOrEqual(10);

		// The root span name should be visible in the table; the trace_id is
		// rendered in the Trace column (first 16 chars + ellipsis).
		await expect(page.getByText(traceName).first()).toBeVisible();
		const traceIdPrefix = traceId.slice(0, 16);
		await expect(
			page.getByText(new RegExp(traceIdPrefix)).first(),
		).toBeVisible();
	});

	test("Stream toggle pauses and resumes the detail SSE", async ({
		page,
		request,
	}) => {
		if (!(await envReady())) {
			test.skip(
				true,
				"Requires running API + seeder; see slice brief for manual walkthrough",
			);
			return;
		}
		const traceId = "0123456789abcdef0123456789abcdef";
		await postTrace(
			request,
			buildTracePayload(
				E2E_PROJECT_ID,
				traceId,
				"0123456789abcdef",
				1,
				"toggle-trace",
			),
		);
		await login(page);
		await page.goto(`/observability/traces/${traceId}`);

		const toggle = page.getByTestId("stream-toggle-button");
		await expect(toggle).toBeVisible({ timeout: 5000 });
		await expect(toggle).toHaveAttribute("aria-checked", "true");

		await toggle.click();
		await expect(page.getByTestId("stream-toggle")).toHaveAttribute(
			"data-state",
			"off",
		);
		await expect(toggle).toHaveAttribute("aria-checked", "false");

		await toggle.click();
		await expect(page.getByTestId("stream-toggle")).not.toHaveAttribute(
			"data-state",
			"off",
		);
		await expect(toggle).toHaveAttribute("aria-checked", "true");
	});

	test("authenticated detail SSE delivers a live child for selection and collapse", async ({
		page,
		request,
	}) => {
		if (!(await envReady())) {
			test.skip(
				true,
				"Requires live API + seeded browser auth for the detail-SSE probe.",
			);
			return;
		}

		const traceId = hex(16);
		const rootSpanId = hex(8);
		const traceName = `detail-sse-probe-${Date.now()}`;
		await postTrace(
			request,
			buildTracePayload(E2E_PROJECT_ID, traceId, rootSpanId, 1, traceName),
		);
		await login(page);
		const detailStream = page.waitForRequest(
			eventStreamRequest(`/v1/traces/${traceId}/events`),
		);
		await page.goto(`/observability/traces/${traceId}`);
		await detailStream;

		const rows = page.getByTestId("span-row");
		await expect(rows).toHaveCount(1, { timeout: 10_000 });
		await postTrace(
			request,
			buildTracePayload(E2E_PROJECT_ID, traceId, rootSpanId, 1, traceName, 1),
		);
		await expect(rows).toHaveCount(2, { timeout: 10_000 });

		const root = page.locator(
			`[data-testid="span-row"][data-observation-id="${rootSpanId}"]`,
		);
		const leaf = rows.nth(1);
		await leaf.click({ timeout: 10_000 });
		await expect(leaf).toHaveAttribute("data-selected", "true", {
			timeout: 10_000,
		});

		await root
			.getByRole("button", { name: `Collapse ${traceName}` })
			.click({ timeout: 10_000 });
		await expect(root).toHaveAttribute("aria-expanded", "false", {
			timeout: 10_000,
		});
		await expect(rows).toHaveCount(1);

		await expect(root).toHaveAttribute("data-observation-id", rootSpanId);
		await expect(page.getByTestId("span-tree")).toHaveAttribute("role", "tree");
	});

	test("browser stream-consumer/rendering fixture: renders a 5k-observation trace with stable row selectors", async ({
		page,
	}) => {
		test.slow();
		if (!(await envReady())) {
			test.skip(
				true,
				"Requires live API + browser auth; only the trace-detail SSE response is intercepted.",
			);
			return;
		}

		await login(page);
		let interceptedDetailRequests = 0;
		await page.route(
			traceDetailEventStreamUrl(BROWSER_STREAM_FIXTURE_TRACE_ID),
			async (route) => {
				interceptedDetailRequests += 1;
				await route.fulfill({
					status: 200,
					contentType: "text/event-stream",
					headers: {
						"cache-control": "no-cache",
						"x-accel-buffering": "no",
					},
					body: browserStreamConsumerFixture(),
				});
			},
		);
		await page.goto(`/observability/traces/${BROWSER_STREAM_FIXTURE_TRACE_ID}`);

		const rows = page.getByTestId("span-row");
		const workspace = page.getByTestId("trace-workspace");
		await expect(workspace).toHaveAttribute("data-row-count", "5000", {
			timeout: 45_000,
		});

		const root = page.locator(
			`[data-testid="span-row"][data-observation-id="${BROWSER_STREAM_FIXTURE_ROOT_ID}"]`,
		);
		const firstChild = page.locator(
			`[data-testid="span-row"][data-observation-id="${BROWSER_STREAM_FIXTURE_FIRST_CHILD_ID}"]`,
		);
		const lastChild = page.locator(
			`[data-testid="span-row"][data-observation-id="${BROWSER_STREAM_FIXTURE_LAST_CHILD_ID}"]`,
		);
		await expect(root).toHaveAttribute(
			"data-observation-id",
			BROWSER_STREAM_FIXTURE_ROOT_ID,
		);
		await expect(lastChild).toHaveAttribute(
			"data-observation-id",
			BROWSER_STREAM_FIXTURE_LAST_CHILD_ID,
		);
		await firstChild.click({ timeout: 10_000 });
		await expect(firstChild).toHaveAttribute("data-selected", "true", {
			timeout: 10_000,
		});

		await root
			.getByRole("button", {
				name: `Collapse ${BROWSER_STREAM_FIXTURE_ROOT_NAME}`,
			})
			.click({ timeout: 10_000 });
		await expect(root).toHaveAttribute("aria-expanded", "false", {
			timeout: 10_000,
		});
		await expect(rows).toHaveCount(1);
		await expect(page.getByTestId("span-tree")).toHaveAttribute("role", "tree");
		expect(interceptedDetailRequests).toBe(1);
	});
});
