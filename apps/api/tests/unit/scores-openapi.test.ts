import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { openapiApp } from "../../src/openapi.js";

test("the public score schema separates input from authenticated evidence", async () => {
	const doc = JSON.parse(
		await (await openapiApp.request("/openapi.json")).text(),
	);
	const routes = doc.paths["/v1/scores"];
	const compile = (schema: object) =>
		new Ajv2020({ strict: false, validateFormats: false }).compile({
			...schema,
			components: doc.components,
		});
	const validInput = compile(
		routes.post.requestBody.content["application/json"].schema,
	);
	const validOutput = compile(
		routes.post.responses[201].content["application/json"].schema,
	);
	const validPage = compile(
		routes.get.responses[200].content["application/json"].schema,
	);
	const input = {
		project_id: crypto.randomUUID(),
		name: "correctness",
		target: { type: "trace", trace_id: "a".repeat(32) },
		value: { type: "numeric", value: 0 },
		evaluator: { name: "support", version: "v1" },
	};
	const saved = {
		...input,
		writer_id: crypto.randomUUID(),
		source: "api",
		created_at: new Date().toISOString(),
		id: crypto.randomUUID(),
	};
	expect(validInput(input)).toBe(true);
	expect(validInput(saved)).toBe(false);
	expect(validOutput(saved)).toBe(true);
	expect(validOutput(input)).toBe(false);
	expect(validPage({ items: [saved], next_cursor: null })).toBe(true);
	expect(validInput({ ...input, value: { type: "boolean", value: 0 } })).toBe(
		false,
	);
	expect(routes.post.security).toEqual([
		{ sessionCookie: [], csrfHeader: [] },
		{ basicAuth: [] },
	]);
	const presence = doc.paths["/v1/scores/targets/presence"]?.get;
	expect(presence).toBeDefined();
	expect(presence.parameters).toContainEqual(
		expect.objectContaining({ name: "trace_id", required: true }),
	);
	const validPresence = compile(
		presence.responses[200].content["application/json"].schema,
	);
	const targets = {
		trace_has_scores: false,
		observation_ids: ["a".repeat(16)],
	};
	expect(validPresence(targets)).toBe(true);
	expect(validPresence({ ...targets, writer_id: saved.writer_id })).toBe(false);
	expect(validPresence({ ...targets, observation_ids: ["bad"] })).toBe(false);
	for (const get of [routes.get, doc.paths["/v1/scores/{id}"].get, presence]) {
		expect(get.security).toEqual([{ sessionCookie: [] }, { basicAuth: [] }]);
		expect(get.parameters).toContainEqual(
			expect.objectContaining({ name: "project_id", required: true }),
		);
	}
});
