import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { projectComparison, type Arm } from "../../src/lib/external-comparison";
import { openapiApp } from "../../src/openapi.js";
import { externalManifest } from "../../src/schemas/external-evaluation-runs";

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

async function document() {
	type JsonBody = {
		content: { "application/json": { schema: { $ref: string } } };
	};
	return (await openapiApp.request("/openapi.json")).json() as Promise<{
		components: { schemas: Record<string, object> };
		paths: {
			"/v1/external-evaluation-runs/{id}/export": {
				get: {
					parameters: { name: string; required: boolean }[];
					responses: Record<number, { headers: object; content: object }>;
				};
			};
			"/v1/external-evaluation-runs/compare": {
				post: {
					parameters: { name: string }[];
					requestBody: JsonBody;
					responses: Record<number, JsonBody>;
				};
			};
		};
	}>;
}

test("external comparison OpenAPI describes strict selectors and nullable evidence without a write key", async () => {
	const doc = await document();
	const op = doc.paths["/v1/external-evaluation-runs/compare"].post;
	const validate = (schema: object) =>
		new Ajv2020({ strict: false, validateFormats: false }).compile({
			...schema,
			components: doc.components,
		});
	const request = validate(op.requestBody.content["application/json"].schema);
	const response = validate(
		op.responses[200]!.content["application/json"].schema,
	);
	const query = {
		baseline: { run_id: id, arm: "a" },
		candidates: [{ run_id: id, arm: "b" }],
		version: "comparison.v1",
		metric: "exact",
	};
	const target = { run_id: id, ...cell };
	for (const view of ["summary", "items", "trials", "categories"])
		expect(request({ ...query, view })).toBe(true);
	expect(request({ ...query, view: "evidence", target })).toBe(true);
	for (const fields of [
		{ view: "summary", limit: 1 },
		{ view: "evidence" },
		{ view: "items", limit: 21 },
		{ view: "summary", candidates: [] },
		{ view: "trials", project_id: id },
	])
		expect(request({ ...query, ...fields })).toBe(false);
	const arm: Arm = {
		...query.baseline,
		build: "b1",
		manifest: externalManifest.parse({
			...manifest,
			arms: [...manifest.arms, { arm: "b", build: "b2" }],
		}),
		state: "sealed_partial",
		reported_by_actor_id: id,
		sealed_by_actor_id: id,
		created_at: now,
		sealed_at: now,
		predecessor_id: null,
		cells: [
			{
				item_key: cell.item_key,
				trial_index: 0,
				category: "basic",
				outcome: null,
				attempt_index: null,
				value: null,
			},
		],
	};
	const result = {
		project_id: id,
		source: "client_reported",
		version: query.version,
		metric: query.metric,
		view: "summary",
		...projectComparison(
			arm,
			[{ ...arm, arm: "b", build: "b2" }],
			query.metric,
		),
		rows: [],
		next_cursor: null,
		evidence: null,
	};
	expect(response(result)).toBe(true);
	expect(response({ ...result, is_pass: true })).toBe(false);
	for (const status of [400, 401, 403, 404, 409, 413, 500])
		expect(op.responses[status]!.content["application/json"].schema.$ref).toBe(
			"#/components/schemas/ErrorEnvelope",
		);
});

test("external OpenAPI strictly accepts real manifest, attempt, receipt and nullable trial shapes", async () => {
	const doc = await document();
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
	const external = Object.entries<unknown>(doc.paths).filter(([path]) =>
		path.startsWith("/v1/external-evaluation-runs"),
	);
	const methods = external.flatMap(([, methods]) =>
		Object.entries(methods as Record<string, { security: unknown }>),
	);
	const operation = doc.paths["/v1/external-evaluation-runs/compare"]?.post;
	expect(operation).toBeDefined();
	expect(operation.parameters.map((p: { name: string }) => p.name)).toEqual([
		"project_id",
	]);
	expect(Object.keys(operation.responses)).toEqual([
		"200",
		"400",
		"401",
		"403",
		"404",
		"409",
		"413",
		"500",
	]);
	expect(methods).toHaveLength(8);
	for (const [method, operation] of methods)
		expect(operation.security).toEqual([
			method === "post"
				? { sessionCookie: [], csrfHeader: [] }
				: { sessionCookie: [] },
			{ basicAuth: [] },
		]);
});

test("external export registers only a scoped GET with binary NDJSON and explicit response headers", async () => {
	const path = (await document()).paths[
		"/v1/external-evaluation-runs/{id}/export"
	];
	expect(Object.keys(path)).toEqual(["get"]);
	const { parameters, responses } = path.get;
	expect(
		parameters
			.filter((p) => p.required)
			.map((p) => p.name)
			.sort(),
	).toEqual(["format", "history", "id", "project_id", "projection"]);
	expect(
		parameters
			.filter((p) => !p.required)
			.map((p) => p.name)
			.sort(),
	).toEqual(["byte_limit", "cursor", "limit"]);
	expect(responses[200]!.content).toEqual({
		"application/x-ndjson": { schema: { type: "string", format: "binary" } },
	});
	expect(responses[200]!.headers).toMatchObject({
		"Content-Disposition": { required: true },
		"Cache-Control": { required: true },
		"X-Glasshouse-Export-Id": { required: true },
		"X-Glasshouse-Next-Cursor": { required: false },
	});
});
