import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { API_BASE, apiJson, authorization } from "../e2e/project-fixture";
import { externalPath } from "./external-results";
import { buildTracePayload, hex } from "./otlp-traces";

export async function seedComparison(
	request: APIRequestContext,
	project: string,
) {
	const trace_id = hex(16),
		observation_id = "9345678901234567",
		root = hex(8);
	const data = buildTracePayload(
		project,
		trace_id,
		root,
		20,
		"synthetic-dispatch",
	);
	const spans = data.resourceSpans[0]!.scopeSpans[0]!.spans;
	spans.at(-1)!.spanId = observation_id;
	const headers = { authorization: authorization() };
	expect(
		(
			await request.post(`${API_BASE}/v1/traces`, {
				headers: { ...headers, "x-glasshouse-project-id": project },
				data,
			})
		).status(),
	).toBe(200);
	async function post(path: string, data: unknown, status = 201) {
		const response = await request.post(
			`${API_BASE}${externalPath}${path}?project_id=${project}`,
			{ headers: { ...headers, "Idempotency-Key": randomUUID() }, data },
		);
		const { run } = await apiJson<{
			run: { id: string; project_id: string; state: string };
		}>(response, status);
		expect(run.project_id).toBe(project);
		return run;
	}
	const manifest = {
		version: "external.v1",
		runner: "synthetic-routing",
		scorer: "queue-match",
		host: "test-lab",
		model: "finch",
		options: "greedy",
		corpus: "sample-orders",
		revision: "r14",
		protocol: "one-turn",
		definitions: [
			{ name: "exact", type: "boolean" },
			{ name: "latency", type: "numeric", unit: "ms" },
			{
				name: "queue",
				type: "categorical",
				allowed_values: ["care", "post", "Failed"],
			},
		],
		comparison: {
			version: "paired.v1",
			suite: "routing",
			scenario: "support",
			runner_revision: "v1",
			scorer_revision: "v2",
			corpus_revision: "v3",
			treatment: "arm_build",
			pairing: "item_trial",
			denominator: "supplied_measured_trials",
			metrics: [
				{
					name: "exact",
					version: "v1",
					role: "quality",
					direction: "higher",
					aggregation: "rate",
				},
				{
					name: "latency",
					version: "v1",
					role: "performance",
					direction: "lower",
					aggregation: "median",
				},
				{
					name: "queue",
					version: "v1",
					role: "quality",
					direction: "unordered",
					aggregation: "frequencies",
				},
			],
		},
	};
	const categories = [
		"orders",
		"payments",
		"returns",
		"sales",
		"shipping",
		"tracking",
		"warehouse",
	];
	const orderItems = [
		"address",
		"cancel",
		"change",
		"invoice",
		"lookup",
		"refund",
		"replacement-with-an-extended-reference-label",
	];
	async function create(
		arms: string[],
		mode: "partial" | "complete" | "uploading",
		shift = false,
	) {
		const items = [
			...orderItems.map((item_key) => ({
				item_key,
				category: shift ? "dispatch" : "orders",
			})),
			...categories
				.slice(1)
				.map((category) => ({ category, item_key: `${category}-check` })),
		];
		const plan = items.flatMap(({ item_key }) =>
			Array.from(
				{ length: item_key === "address" ? 7 : 1 },
				(_, trial_index) => ({ item_key, trial_index }),
			),
		);
		const cells = arms
			.flatMap((arm) => plan.map((cell) => ({ ...cell, arm })))
			.filter((c) => !shift || c.item_key !== "lookup");
		const { id } = await post("", {
			manifest: {
				...manifest,
				items,
				arms: arms.map((arm) => ({ arm, build: `${arm}-v3` })),
			},
			cells,
		});
		if (mode === "uploading") return id;
		const attempts = cells.flatMap((cell) => {
			const { arm, item_key, trial_index } = cell;
			const n = plan.findIndex(
				(p) => p.item_key === item_key && p.trial_index === trial_index,
			);
			if (mode === "partial" && n === 1) return [];
			const outcome =
				mode === "partial"
					? ((
							{ 2: "unavailable", 3: "excluded", 4: "failed" } as Record<
								number,
								string
							>
						)[n] ?? "measured")
					: "measured";
			const scores =
				outcome !== "measured"
					? []
					: [
							{
								name: "exact",
								type: "boolean",
								value: arm === "control" ? n % 2 === 1 : n % 3 !== 1,
							},
							{
								name: "latency",
								type: "numeric",
								value: n === 0 ? 0 : n + (arm === "control" ? 30 : 12),
								unit: "ms",
							},
							{
								name: "queue",
								type: "categorical",
								value: n === 4 ? "Failed" : n % 2 ? "care" : "post",
							},
						].filter(
							(s) =>
								!(mode === "partial" && n === 5 && s.name === "exact") &&
								!(arm === "offline" && n === 1 && s.name === "latency"),
						);
			const first = { ...cell, outcome, scores, attempt_index: 0 };
			if (arm === "control" && n === 0)
				return [
					{ ...first, attempt_index: 3, trace: { trace_id, observation_id } },
					{ ...first, outcome: "failed", scores: [] },
				];
			if (arm === "control" && n === 1)
				return [{ ...first, trace: { trace_id } }];
			return [first];
		});
		await post(`/${id}/attempts/batch`, { attempts });
		expect((await post(`/${id}/seal`, { mode }, 200)).state).toBe(
			`sealed_${mode}`,
		);
		return id;
	}
	const shifted = await create(["rerouted"], "complete", true);
	for (let i = 0; i < 4; i++) await create([`pending-${i}`], "uploading");
	const partial = await create(["pilot"], "partial");
	const matched = await create(["control", "compact", "offline"], "complete");
	return { matched, partial, shifted, trace_id, observation_id, root };
}
export function controls(page: Page) {
	const main = page.getByRole("main");
	const button = (name: string) =>
		main.getByRole("button", { name, exact: true });
	const field = (name: string) => main.getByLabel(name, { exact: true });
	async function side(label: string, run: string, arm: string) {
		await field(`${label} run`).selectOption(run);
		await field(`${label} arm`).selectOption(arm);
	}
	return { main, button, field, side };
}
