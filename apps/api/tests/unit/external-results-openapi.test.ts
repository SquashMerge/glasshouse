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
		paths: Record<
			`/v1/external-evaluation-runs/${"compare" | "history" | "revision-status"}`,
			{
				post: {
					operationId: string;
					parameters: { name: string }[];
					requestBody: JsonBody;
					responses: Record<number, JsonBody>;
				};
			}
		> & {
			"/v1/external-evaluation-runs/{id}/export": {
				get: {
					parameters: { name: string; required: boolean }[];
					responses: Record<number, { headers: object; content: object }>;
				};
			};
		};
	}>;
}

test("external revision status exposes named response models for client generation", async () => {
	const doc = await document();
	const { schemas } = doc.components;
	const { responses } =
		doc.paths["/v1/external-evaluation-runs/revision-status"].post;
	const ref = (name: string) => {
		expect(schemas[name], name).toBeDefined();
		return { $ref: `#/components/schemas/${name}` };
	};
	expect(responses[200]!.content["application/json"].schema).toEqual(
		ref("ExternalRevisionStatus"),
	);
	expect(responses[503]!.content["application/json"].schema).toEqual(
		ref("ExternalRevisionIndeterminate"),
	);
	const variants = [
		["ExternalRevisionNoMatch", ["no_match"], null],
		[
			"ExternalRevisionUploading",
			["uploading"],
			"ExternalRevisionUploadingRun",
		],
		[
			"ExternalRevisionSealed",
			["sealed_partial", "sealed_complete"],
			"ExternalRevisionSealedRun",
		],
	] as const;
	expect(schemas.ExternalRevisionStatus).toMatchObject({
		oneOf: variants.map(([name]) => ref(name)),
	});
	for (const [name, statuses, run] of variants) {
		expect(schemas[name]).toMatchObject({
			properties: {
				status: { enum: statuses },
				selector: ref("ExternalRevisionSelector"),
				run: run ? ref(run) : { type: "null" },
			},
		});
	}
});

test("external revision status OpenAPI separates absence, recording and indeterminate", async () => {
	const doc = await document();
	const path = doc.paths["/v1/external-evaluation-runs/revision-status"];
	expect(Object.keys(path)).toEqual(["post"]);
	const op = path.post;
	expect(op.operationId).toBe("readExternalRevisionStatus");
	expect(op.parameters).toMatchObject([
		{ name: "project_id", in: "query", required: true },
	]);
	expect(op.parameters).toHaveLength(1);
	expect(op.requestBody).toMatchObject({ required: true });
	expect(Object.keys(op.responses)).toEqual([
		"200",
		"400",
		"401",
		"403",
		"404",
		"413",
		"500",
		"503",
	]);
	for (const code of [400, 401, 403, 404, 413, 500])
		expect(op.responses[code]!.content["application/json"].schema.$ref).toBe(
			"#/components/schemas/ErrorEnvelope",
		);
	const validate = (body: typeof op.requestBody) =>
		new Ajv2020({ strict: false, validateFormats: false }).compile({
			...body.content["application/json"].schema,
			components: doc.components,
		});
	const request = validate(op.requestBody),
		response = validate(op.responses[200]!),
		unavailable = validate(op.responses[503]!);
	const selector = { suite: "S", scenario: "path", arm: "a", build: "B1" };
	const version = "revision-status.v1";
	const query = { version, ...selector };
	expect(request(query)).toBe(true);
	for (const key of Object.keys(query))
		expect(request({ ...query, [key]: undefined })).toBe(false);
	for (const fields of [
		{ build: "" },
		{ arm: "x".repeat(49) },
		{ version: "history.v1" },
		{ cursor: "a" },
		{ metric: "exact" },
		{ baseline: id },
		{ project_id: id },
	])
		expect(request({ ...query, ...fields })).toBe(false);
	const common = {
		version,
		project_id: id,
		selector,
		source: "client_reported",
	};
	const recording = {
		run_id: id,
		created_at: now,
		sealed_at: null,
		arm_planned: false,
	};
	const upload = { ...common, status: "uploading", run: recording };
	expect(response({ ...common, status: "no_match", run: null })).toBe(true);
	expect(response(upload)).toBe(true);
	for (const status of ["sealed_partial", "sealed_complete"]) {
		expect(
			response({ ...common, status, run: { ...recording, sealed_at: now } }),
		).toBe(true);
		expect(response({ ...upload, status })).toBe(false);
	}
	for (const fields of [
		{ status: "no_match" },
		{ status: "indeterminate" },
		{ project_id: undefined },
		{ source: "managed" },
		{ run: null },
		{ selector: { ...selector, build: undefined } },
		{ selector: { ...selector, metric: "exact" } },
		{ run: { ...recording, arm_planned: undefined } },
		{ run: { ...recording, sealed_at: now } },
		{ run: { ...recording, reported_by_actor_id: id } },
		{ manifest },
		{ attempts: [] },
		{ is_pass: true },
	])
		expect(response({ ...upload, ...fields })).toBe(false);
	const retry = { status: "indeterminate", retryable: true };
	expect(unavailable(retry)).toBe(true);
	expect(unavailable({ ...retry, retryable: false })).toBe(false);
	expect(unavailable({ ...retry, message: "detail" })).toBe(false);
	expect(unavailable(upload)).toBe(false);
});

test("external history OpenAPI closes the read selection and bounded nullable projections", async () => {
	const doc = await document();
	const path = doc.paths["/v1/external-evaluation-runs/history"];
	expect(path).toBeDefined();
	expect(Object.keys(path)).toEqual(["post"]);
	const op = path.post;
	expect(op.operationId).toBe("readExternalHistory");
	expect(op.parameters.map((p) => p.name)).toEqual(["project_id"]);
	for (const status of [400, 401, 403, 404, 409, 413, 500])
		expect(op.responses[status]!.content["application/json"].schema.$ref).toBe(
			"#/components/schemas/ErrorEnvelope",
		);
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
		version: "history.v1",
		baseline: { run_id: id, arm: "a" },
		candidate_arm: "Variant",
		metric: "exact",
	};
	expect(request(query)).toBe(true);
	expect(request({ ...query, build: "B2", limit: 1, cursor: "abc" })).toBe(
		true,
	);
	for (const fields of [
		{ baseline: { ...query.baseline, build: "b1" } },
		{ baseline: undefined },
		{ candidate_arm: "" },
		{ candidate_arm: undefined },
		{ build: "a b" },
		{ metric: undefined },
		{ version: "History.v1" },
		{ limit: 0 },
		{ limit: 5 },
		{ limit: "2" },
		{ limit: 1.5 },
		{ cursor: "x".repeat(321) },
		{ cursor: "" },
		{ project_id: id },
		{ view: "summary" },
	])
		expect(request({ ...query, ...fields })).toBe(false);
	const baseline = {
		...query.baseline,
		build: "b1",
		sealed_at: now,
		state: "sealed_complete",
		compatibility: "compatible",
		reasons: [],
		coverage: run.coverage,
		denominator: 1,
		omitted: 0,
		distinct_items: 1,
		summary: {
			true_count: 0,
			rate: 0,
			mean: null,
			median: null,
			p25: null,
			p75: null,
			p90: null,
			descriptive_wilson_95: { lower: 0, upper: 0.8 },
		},
	};
	const mismatch = {
		...baseline,
		arm: "Variant",
		compatibility: "incompatible",
		reasons: ["runner"],
		summary: null,
	};
	const result = {
		version: query.version,
		project_id: id,
		source: "client_reported",
		selector: {
			suite: "s",
			scenario: "test",
			candidate_arm: "Variant",
			build: null,
			limit: 4,
		},
		metric: {
			name: "exact",
			type: "boolean",
			unit: null,
			version: "v1",
			role: "quality",
			direction: "higher",
			aggregation: "rate",
		},
		baseline,
		points: [mismatch],
		scanned_seals: 1,
		next_cursor: null,
	};
	expect(response(result)).toBe(true);
	expect(response({ ...result, points: [], next_cursor: "abc" })).toBe(true);
	for (const fields of [
		{ is_pass: true },
		{ scanned_seals: 5 },
		{ baseline: { ...baseline, manifest } },
		{ baseline: { ...baseline, summary: null } },
		{ points: Array(5).fill(mismatch) },
		{ points: [{ ...mismatch, summary: baseline.summary }] },
		{ points: [{ ...mismatch, reasons: ["unknown"] }] },
		{ points: [{ ...mismatch, trace: null }] },
		{ points: [{ ...baseline, summary: { ...baseline.summary, delta: 0 } }] },
	])
		expect(response({ ...result, ...fields })).toBe(false);
});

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

test("external comparison OpenAPI supports a bounded overview without changing single-metric models", async () => {
	const doc = await document();
	const op = doc.paths["/v1/external-evaluation-runs/compare"].post;
	expect(op.requestBody.content["application/json"].schema.$ref).toBe(
		"#/components/schemas/CompareExternalRuns",
	);
	expect(doc.components.schemas.CompareExternalRuns).toMatchObject({
		discriminator: {
			propertyName: "view",
			mapping: { overview: "#/components/schemas/ExternalOverviewQuery" },
		},
	});
	const validate = (schema: object) =>
		new Ajv2020({ strict: false, validateFormats: false }).compile({
			...schema,
			components: doc.components,
		});
	const request = validate(op.requestBody.content["application/json"].schema);
	const response = validate(
		op.responses[200]!.content["application/json"].schema,
	);
	const baseline = { run_id: id, arm: "a" };
	const candidate = { run_id: id, arm: "b" };
	const query = {
		version: "comparison.v1",
		view: "overview",
		baseline,
		candidates: [candidate],
	};
	expect(request(query)).toBe(true);
	for (const fields of [
		{ candidates: [] },
		{ candidates: [candidate, { ...candidate, arm: "c" }] },
		{ candidates: [{ ...candidate, build: "b2" }] },
		{ metric: "exact" },
		{ limit: 1 },
		{ cursor: "abc" },
		{ category: "basic" },
		{ target: { run_id: id, ...cell } },
	])
		expect(request({ ...query, ...fields })).toBe(false);

	const left = { ...baseline, build: "b1", state: "sealed_partial" as const };
	const right = {
		...candidate,
		build: "b2",
		state: "sealed_complete" as const,
	};
	const arm = {
		manifest: externalManifest.parse({
			...manifest,
			arms: [left, right].map(({ arm, build }) => ({ arm, build })),
		}),
		reported_by_actor_id: id,
		sealed_by_actor_id: id,
		created_at: now,
		sealed_at: now,
		predecessor_id: null,
		cells: [],
	};
	const pair = projectComparison(
		{ ...left, ...arm },
		[{ ...right, ...arm }],
		"exact",
	);
	const row = {
		metric: "exact",
		baseline: pair.baseline.summary,
		candidate: pair.candidates[0]!.summary,
		baseline_unit: null,
		candidate_unit: null,
		comparison: pair.candidates[0]!.comparison,
	};
	const result = {
		project_id: id,
		source: "client_reported",
		version: "comparison.v1",
		view: "overview",
		baseline: left,
		candidate: right,
		metrics: [row],
	};
	expect(response(result)).toBe(true);
	for (const fields of [
		{ baseline: { ...left, state: "uploading" } },
		{ baseline: { ...left, manifest } },
		{ candidate: { ...right, reported_by_actor_id: id } },
		{ metrics: [] },
		{ metrics: Array(17).fill(row) },
		{ metrics: [{ ...row, candidate_unit: undefined }] },
		{ metrics: [{ ...row, trace: null }] },
		{ rows: [] },
		{ evidence: null },
	])
		expect(response({ ...result, ...fields })).toBe(false);
	expect(doc.components.schemas.ExternalComparison).toMatchObject({
		properties: {
			view: { enum: ["summary", "categories", "items", "trials", "evidence"] },
		},
	});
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
	expect(methods).toHaveLength(10);
	const root = "/v1/external-evaluation-runs";
	expect(
		external
			.flatMap(([path, methods]) =>
				Object.keys(methods as object).map(
					(method) => `${method} ${path.slice(root.length)}`,
				),
			)
			.sort(),
	).toEqual([
		"get ",
		"get /{id}",
		"get /{id}/export",
		"get /{id}/trials",
		"post ",
		"post /compare",
		"post /history",
		"post /revision-status",
		"post /{id}/attempts/batch",
		"post /{id}/seal",
	]);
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
