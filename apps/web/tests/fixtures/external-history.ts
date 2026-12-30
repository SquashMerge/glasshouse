import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import { API_BASE, apiJson, authorization } from "../e2e/project-fixture";
import { externalPath } from "./external-results";

export async function seedHistory(request: APIRequestContext, project: string) {
	const suite = `synthetic-${randomUUID().slice(0, 8)}`;
	const scenario = "dispatch";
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
		const { run } = await apiJson<{
			run: { id: string; project_id: string; state: string };
		}>(response, status);
		expect(run.project_id).toBe(project);
		return run;
	}
	async function report(
		build: string,
		value: number,
		mode: "complete" | "partial" | "uploading" | "shift" = "complete",
		arm = "pilot",
	) {
		const items = ["refund", "replacement", "address"].map((item_key) => ({
			item_key,
			category: "orders",
		}));
		const cells = items.flatMap(({ item_key }) =>
			[0, 1].map((trial_index) => ({ arm, item_key, trial_index })),
		);
		const manifest = {
			version: "external.v1",
			runner: "synthetic-routing",
			scorer: "queue-match",
			host: "test-lab",
			model: "finch",
			options: "greedy",
			corpus: "orders",
			revision: "r14",
			protocol: "one-turn",
			arms: [
				{ arm, build },
				{ arm: "unplanned", build },
			],
			items,
			definitions: [
				{ name: "latency", type: "numeric", unit: "ms" },
				{ name: "exact", type: "boolean" },
				{
					name: "queue",
					type: "categorical",
					allowed_values: ["care", "post"],
				},
			],
			comparison: {
				version: "paired.v1",
				suite,
				scenario,
				runner_revision: "v1",
				scorer_revision: mode === "shift" ? "v3" : "v2",
				corpus_revision: "v1",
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
		const { id } = await post("", { manifest, cells });
		if (mode === "uploading") return id;
		const partial = mode === "partial";
		const attempts = cells.slice(0, partial ? 5 : 6).map((cell, i) => {
			const outcome = partial
				? (["failed", "excluded", "unavailable"][i] ?? "measured")
				: "measured";
			return {
				...cell,
				outcome,
				attempt_index: 0,
				scores:
					outcome !== "measured"
						? []
						: [
								{ name: "queue", type: "categorical", value: "care" },
								{ name: "latency", type: "numeric", unit: "ms", value },
								{ name: "exact", type: "boolean", value: arm === "control" },
							].filter(
								(score) =>
									!partial ||
									(score.name !== "exact" &&
										!(i === 3 && score.name === "latency")),
							),
			};
		});
		await post(`/${id}/attempts/batch`, { attempts });
		const seal = partial ? "partial" : "complete";
		expect((await post(`/${id}/seal`, { mode: seal }, 200)).state).toBe(
			`sealed_${seal}`,
		);
		return id;
	}
	const oldest = await report("build-18", 13);
	const repeat = await report("build-21", 12);
	// Four unrelated seals, including the baseline, between matching windows.
	for (let i = 0; i < 3; i++)
		await report(`other-${i}`, 9, "complete", "other");
	const baseline = await report("build-19", 11, "complete", "control");
	const same = await report("build-19", 14);
	const shifted = await report("build-20", 18, "shift");
	const partial = await report("build-21", 0, "partial");
	const latest = await report("build-21", 8);
	const uploading = await report("build-21", 8, "uploading");
	return {
		suite,
		scenario,
		baseline,
		same,
		shifted,
		partial,
		latest,
		uploading,
		oldest,
		repeat,
	};
}
