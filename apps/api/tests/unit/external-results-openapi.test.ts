import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { openapiApp } from "../../src/openapi.js";

const id = "00000000-0000-4000-8000-000000000001";
const cell = { arm: "a", item_key: "one", trial_index: 0 };
const attempt = {
	...cell,
	attempt_index: 0,
	outcome: "measured",
	scores: [{ name: "exact", type: "boolean", value: false }],
};
const manifest = {
	version: "external.v1",
	runner: "alpha",
	scorer: "exact",
	host: "one",
	model: "model",
	options: "v1",
	corpus: "set",
	revision: "r1",
	protocol: "v1",
	arms: [{ arm: "a", build: "b1" }],
	items: [{ item_key: "one", category: "basic" }],
	definitions: [{ name: "exact", type: "boolean" }],
};
const now = "2026-01-01T00:00:00.000Z";
const run = {
	id,
	project_id: id,
	reported_by_actor_id: id,
	predecessor_id: null,
	manifest,
	state: "uploading",
	source: "client_reported",
	created_at: now,
	sealed_at: null,
	sealed_by_actor_id: null,
	coverage: {
		planned: 1,
		observed: 1,
		missing: 0,
		eligible: 1,
		failed: 0,
		excluded: 0,
		unavailable: 0,
	},
};

test("external OpenAPI strictly accepts real manifest, attempt, receipt and nullable trial shapes", async () => {
	const doc = await (await openapiApp.request("/openapi.json")).json();
	for (const [name, value] of Object.entries({
		CreateExternalRun: { manifest, cells: [cell] },
		AppendExternalAttempts: { attempts: [attempt] },
		ExternalTrialPage: {
			run_id: id,
			project_id: id,
			state: run.state,
			coverage: run.coverage,
			items: [],
			next_cursor: null,
		},
		ExternalBatchReceipt: {
			run,
			batch_id: id,
			attempt_ids: [id],
			replayed: false,
		},
		ExternalTrial: {
			...cell,
			category: "basic",
			latest_attempt_index: 0,
			attempts: [
				{
					...attempt,
					id,
					batch_id: id,
					received_at: now,
					reported_by_actor_id: id,
					trace: null,
				},
			],
		},
	})) {
		const validate = new Ajv2020({
			strict: false,
			validateFormats: false,
		}).compile({ ...doc.components.schemas[name], components: doc.components });
		expect(validate(value)).toBe(true);
		expect(validate({ ...value, is_pass: true })).toBe(false);
		if (name === "AppendExternalAttempts") {
			expect(validate({ attempts: [{ ...attempt, trace: null }] })).toBe(false);
		}
	}
	const external = Object.entries(doc.paths).filter(([path]) =>
		path.startsWith("/v1/external-evaluation-runs"),
	);
	const methods = external.flatMap(([, methods]) =>
		Object.entries(methods as Record<string, { security: unknown }>),
	);
	expect(methods).toHaveLength(6);
	for (const [method, operation] of methods)
		expect(operation.security).toEqual([
			method === "post"
				? { sessionCookie: [], csrfHeader: [] }
				: { sessionCookie: [] },
			{ basicAuth: [] },
		]);
});
