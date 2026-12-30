import { describe, expect, it } from "bun:test";
import { normalizeTokenUsage } from "../../src/db/usage-normalization.js";
import type { Span } from "../../src/schemas/otlp.js";

type KeyValue = Span["attributes"][number];

function count(key: string, intValue: number | string): KeyValue {
	return { key, value: { intValue } };
}

const fields = [
	["input_tokens", "gen_ai.usage.input_tokens", "llm.token_count.prompt"],
	["output_tokens", "gen_ai.usage.output_tokens", "llm.token_count.completion"],
	[
		"cache_read_input_tokens",
		"gen_ai.usage.cache_read.input_tokens",
		"llm.token_count.prompt_details.cache_read",
	],
	[
		"cache_write_input_tokens",
		"gen_ai.usage.cache_write.input_tokens",
		"llm.token_count.prompt_details.cache_write",
	],
	["reasoning_tokens", "llm.token_count.completion_details.reasoning"],
	["total_tokens", "llm.token_count.total"],
] as const;

const absent = { status: "absent", value: null, source: null } as const;
const invalid = { status: "invalid", value: null, source: null } as const;
const duplicate = { status: "duplicate", value: null, source: null } as const;
const conflict = { status: "conflict", value: null, source: null } as const;

for (const [field, primary, fallback] of fields) {
	describe(field, () => {
		const read = (...attributes: KeyValue[]) =>
			normalizeTokenUsage(attributes)[field];

		it("distinguishes zero, absence, invalid values and duplicate keys", () => {
			expect(read()).toEqual(absent);
			for (const key of fallback ? [primary, fallback] : [primary]) {
				const zero = count(key, "0");
				expect(read(zero)).toEqual({
					status: "reported",
					value: 0,
					source: key,
				});
				expect(read(count(key, -1))).toEqual(invalid);
				expect(read(zero, zero)).toEqual(duplicate);
				expect(read(zero, count(key, 1))).toEqual(duplicate);
			}
		});

		if (!fallback) return;
		it("prefers GenAI only for equivalent aliases, regardless of order", () => {
			const genAI = count(primary, "10");
			const equivalent = count(fallback, 10);
			const different = count(fallback, 11);
			const reported = {
				status: "reported",
				value: 10,
				source: primary,
			} as const;
			expect(read(genAI, equivalent)).toEqual(reported);
			expect(read(equivalent, genAI)).toEqual(reported);
			expect(read(genAI, different)).toEqual(conflict);
			expect(read(different, genAI)).toEqual(conflict);
			expect(read(genAI, genAI, equivalent)).toEqual(duplicate);
			expect(read(genAI, equivalent, equivalent)).toEqual(duplicate);
		});

		it("does not hide a present but invalid alias", () => {
			expect(read({ key: primary }, count(fallback, 3))).toEqual(invalid);
			expect(read(count(fallback, 3), count(primary, "1.5"))).toEqual(invalid);
			expect(read(count(primary, 3), count(fallback, -1))).toEqual(invalid);
		});
	});
}

it("checks the typed numeral before conversion without losing other fields", () => {
	const key = "gen_ai.usage.input_tokens";
	const malformed: KeyValue[] = [
		{ key },
		{ key, value: {} },
		{ key, value: { intValue: null } },
		{ key, value: { stringValue: "5" } },
		{ key, value: { boolValue: true } },
		{ key, value: { intValue: 1, doubleValue: 1 } },
		{ key, value: { intValue: 1, extension: true } },
		{ ...count(key, 1), extension: true },
		...[
			"",
			" 1",
			"1\n",
			"+1",
			"-1",
			"0xff",
			"1e2",
			"1.0",
			"1.00000000000000001",
			"9007199254740992",
			"9223372036854775807",
			"0".repeat(20),
			1.5,
			Number.MAX_SAFE_INTEGER + 1,
		].map((n) => count(key, n)),
		...[
			-1,
			0.5,
			Number.MAX_SAFE_INTEGER + 1,
			NaN,
			Infinity,
			"-Infinity",
			"NaN",
			"Infinity",
			"3",
		].map((doubleValue) => ({ key, value: { doubleValue } })),
	];
	for (const attribute of malformed) {
		const usage = normalizeTokenUsage([
			attribute,
			count("llm.token_count.completion", 7),
		]);
		expect(usage.input_tokens).toEqual(invalid);
		expect(usage.output_tokens).toEqual({
			status: "reported",
			value: 7,
			source: "llm.token_count.completion",
		});
	}
});

it("keeps safe integral measurements and a reported total without adding details", () => {
	const usage = normalizeTokenUsage([
		count("llm.token_count.prompt", "100"),
		{ key: "gen_ai.usage.output_tokens", value: { doubleValue: 50 } },
		count("gen_ai.usage.cache_read.input_tokens", 8),
		count("llm.token_count.prompt_details.cache_write", 2),
		count("llm.token_count.completion_details.reasoning", 4),
		count("llm.token_count.total", "150"),
	]);
	expect(usage.input_tokens.value).toBe(100);
	expect(usage.output_tokens.value).toBe(50);
	expect(usage.cache_read_input_tokens.value).toBe(8);
	expect(usage.cache_write_input_tokens.value).toBe(2);
	expect(usage.reasoning_tokens.value).toBe(4);
	expect(usage.total_tokens).toEqual({
		status: "reported",
		value: 150,
		source: "llm.token_count.total",
	});
});

it("does not assume complete components or perform an unsafe sum", () => {
	for (const [input, output] of [
		["gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens"],
		["llm.token_count.prompt", "llm.token_count.completion"],
		["gen_ai.usage.input_tokens", "llm.token_count.completion"],
	] as const) {
		const pair = [count(input, "10"), count(output, 20)];
		expect(normalizeTokenUsage(pair).total_tokens).toEqual(absent);
		expect(
			normalizeTokenUsage([...pair, count("llm.token_count.total", -1)])
				.total_tokens,
		).toEqual(invalid);
		const large = normalizeTokenUsage([
			count(input, "9007199254740991"),
			count(output, 1),
		]);
		expect(large.input_tokens.value).toBe(Number.MAX_SAFE_INTEGER);
		expect(large.total_tokens).toEqual(absent);
	}
});

it("ignores unrelated attributes rather than guessing usage or currency", () => {
	expect(
		normalizeTokenUsage([
			count("llm.cost.total", 1),
			count("cost_usd", 1),
			count("gen_ai.usage.total_tokens", 3),
			{ key: "scores_summary", value: { stringValue: "input_tokens:3" } },
		]),
	).toEqual(normalizeTokenUsage([]));
});
