import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import { API_BASE, apiJson, authorization } from "../e2e/project-fixture";
import { buildTracePayload, hex } from "./otlp-traces";

export const externalPath = "/v1/external-evaluation-runs";

async function ingest(request: APIRequestContext, projectId: string) {
	const trace_id = hex(16);
	const data = buildTracePayload(
		projectId,
		trace_id,
		hex(8),
		2,
		"synthetic-routing",
	);
	// A valid digit-only span must round-trip as text, not a JSON number.
	const observation_id = "9345678901234567";
	data.resourceSpans[0]!.scopeSpans[0]!.spans[1]!.spanId = observation_id;
	const response = await request.post(`${API_BASE}/v1/traces`, {
		headers: {
			authorization: authorization(),
			"x-glasshouse-project-id": projectId,
		},
		data,
	});
	expect(response.status()).toBe(200);
	return { trace_id, observation_id };
}

export async function seedExternalResults(
	request: APIRequestContext,
	projectId: string,
	otherId: string,
) {
	const url = (path: string) =>
		`${API_BASE}${externalPath}${path}?project_id=${projectId}`;
	const headers = { authorization: authorization() };
	async function post(path: string, data: unknown, status = 201) {
		const response = await request.post(url(path), {
			headers: { ...headers, "Idempotency-Key": randomUUID() },
			data,
		});
		const { run } = await apiJson<{
			run: { id: string; project_id: string; state: string };
		}>(response, status);
		expect(run.project_id).toBe(projectId);
		return run;
	}
	const trace = await ingest(request, projectId);
	const foreign = await ingest(request, otherId);
	const items = [
		"returns",
		"shipping",
		"exchange",
		"invoice",
		"refund",
		"tracking",
		"address-change-with-an-extended-reference-label",
	].map((item_key, index) => ({
		item_key,
		category: index % 2 ? "delivery" : "support",
	}));
	const cells = items.map(({ item_key }, i) => ({
		item_key,
		arm: i % 2 ? "compact" : "standard",
		trial_index: 0,
	}));
	async function create(runner: string, count = 1) {
		const manifest = {
			version: "external.v1",
			runner,
			scorer: "route-match-v2",
			host: "demo-lab",
			model: "finch-small",
			options: "greedy",
			corpus: "synthetic-tickets",
			revision: "r14",
			protocol: "single-turn",
			arms: [
				{ arm: "standard", build: "build-24" },
				{ arm: "compact", build: "build-26" },
			],
			items: items.slice(0, count),
			definitions: [
				{ name: "exact", type: "boolean" },
				{ name: "latency", type: "numeric", unit: "ms" },
				{
					name: "queue",
					type: "categorical",
					allowed_values: ["orders", "billing"],
				},
			],
		};
		return (await post("", { manifest, cells: cells.slice(0, count) })).id;
	}
	const measured = {
		...cells[0],
		attempt_index: 0,
		outcome: "measured",
		scores: [
			{ name: "exact", type: "boolean", value: false },
			{ name: "latency", type: "numeric", unit: "ms", value: 0 },
			{ name: "queue", type: "categorical", value: "billing" },
		],
	};
	const oldest = await create("routing-pilot");
	for (const runner of [
		"mailbox-v1",
		"queue-check",
		"helpdesk-nightly",
		"dispatch-canary",
	])
		await create(runner);
	const complete = await create("routing-smoke");
	await post(`/${complete}/attempts/batch`, { attempts: [measured] });
	expect(
		(await post(`/${complete}/seal`, { mode: "complete" }, 200)).state,
	).toBe("sealed_complete");
	const partial = await create("routing-suite", cells.length);
	const batch = `/${partial}/attempts/batch`;
	await post(batch, {
		attempts: [
			{ ...measured, attempt_index: 3, trace },
			{
				...cells[1],
				attempt_index: 0,
				outcome: "failed",
				scores: [],
				trace: foreign,
			},
			{
				...cells[2],
				attempt_index: 0,
				outcome: "unavailable",
				scores: [],
				trace: { trace_id: trace.trace_id, observation_id: hex(8) },
			},
			{ ...cells[3], attempt_index: 0, outcome: "excluded", scores: [] },
			{
				...measured,
				...cells[5],
				scores: [{ name: "latency", type: "numeric", unit: "ms", value: 12.5 }],
				trace: { trace_id: trace.trace_id },
			},
		],
	});
	// Receive an earlier attempt last. Receipt time must not override index 3.
	await post(batch, {
		attempts: [
			{ ...cells[0], attempt_index: 1, outcome: "failed", scores: [] },
		],
	});
	expect((await post(`/${partial}/seal`, { mode: "partial" }, 200)).state).toBe(
		"sealed_partial",
	);
	const trials = await apiJson<{
		items: { attempts: { trace: unknown; received_at: string }[] }[];
	}>(await request.get(url(`/${partial}/trials`), { headers }));
	expect(trials).toMatchObject({
		coverage: {
			planned: 7,
			observed: 5,
			eligible: 2,
			excluded: 1,
			missing: 2,
			failed: 1,
			unavailable: 1,
		},
	});
	expect(trials.items[0]).toMatchObject({
		latest_attempt_index: 3,
		attempts: [
			{ attempt_index: 3, trace },
			{ attempt_index: 1, trace: null },
		],
	});
	expect(trials.items[1]!.attempts[0]!.trace).toBeNull();
	expect(trials.items[2]!.attempts[0]!.trace).toBeNull();
	return {
		partial,
		complete,
		oldest,
		trace,
		foreign,
		attempts: trials.items[0]!.attempts,
		lastItem: items.at(-1)!.item_key,
	};
}
