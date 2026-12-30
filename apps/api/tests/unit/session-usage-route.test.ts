import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { openapiApp } from "../../src/openapi.js";
import { ErrorEnvelope } from "../../src/schemas/common.js";

async function contract() {
	const doc = JSON.parse(
		await (await openapiApp.request("/openapi.json")).text(),
	);
	const route = doc.paths["/v1/session-usage"];
	expect(route).toBeDefined();
	expect(Object.keys(route)).toEqual(["get"]);
	return { operation: route.get, components: doc.components };
}

test("session usage is one product GET with exactly four required scalar selectors", async () => {
	const { operation } = await contract();
	expect(operation.security).toEqual([
		{ sessionCookie: [] },
		{ basicAuth: [] },
	]);
	expect(operation.parameters).toHaveLength(4);
	for (const name of [
		"project_id",
		"filter[session_id]",
		"filter[time.from]",
		"filter[time.to]",
	]) {
		expect(operation.parameters).toContainEqual(
			expect.objectContaining({
				name,
				in: "query",
				required: true,
				schema: expect.objectContaining({ type: "string" }),
			}),
		);
	}
	expect(Object.keys(operation.responses)).toEqual([
		"200",
		"400",
		"401",
		"404",
		"413",
		"500",
		"503",
		"504",
	]);
});

test("session usage OpenAPI examples pass runtime validation and never permit extra evidence", async () => {
	const { operation, components } = await contract();
	const { SessionUsage } = await import("../../src/schemas/session-usage.js");
	for (const status of [200, 400, 401, 404, 413, 500, 503, 504]) {
		const media = operation.responses[status].content["application/json"];
		const validate = new Ajv2020({
			strict: false,
			validateFormats: false,
		}).compile({ ...media.schema, components });
		const example = media.example;
		expect(validate(example)).toBe(true);
		if (status === 200) {
			expect(SessionUsage.parse(example)).toEqual(example);
			expect(example.input_tokens.reported_sum).toBe("0");
			expect(example.total_tokens.reported_sum).toBeNull();
			for (const patch of [
				{ session_id: "extra" },
				{ status: "unavailable" },
				{ status: "no_measurement" },
				{ contributing: 0 },
				{ observations: 2 },
				{ input_tokens: { ...example.input_tokens, reported_sum: null } },
				{ total_tokens: { ...example.total_tokens, reported_sum: "0" } },
				{ output_tokens: { ...example.output_tokens, absent: 0 } },
			]) {
				expect(SessionUsage.safeParse({ ...example, ...patch }).success).toBe(
					false,
				);
			}
			expect(validate({ ...example, trace_id: "extra" })).toBe(false);
			expect(
				validate({
					...example,
					input_tokens: { ...example.input_tokens, source: "extra" },
				}),
			).toBe(false);
		} else {
			expect(ErrorEnvelope.parse(example)).toEqual(example);
			if ([413, 503, 504].includes(status)) {
				expect(example.details.status).toBe("unavailable");
				expect(validate({ ...example, observations: 1 })).toBe(false);
				expect(
					validate({
						...example,
						details: { ...example.details, contributing: 1 },
					}),
				).toBe(false);
				expect(
					validate({
						...example,
						details: { ...example.details, reason: "raw" },
					}),
				).toBe(false);
			}
		}
	}
});
