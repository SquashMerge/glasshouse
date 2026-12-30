import { expect, it } from "bun:test";
import { classifyModelInvocation } from "../../src/db/usage-invocation-evidence.js";
import type { Span } from "../../src/schemas/otlp.js";

type KeyValue = Span["attributes"][number];

function attr(key: string, stringValue: string): KeyValue {
	return { key, value: { stringValue } };
}

const kindKey = "openinference.span.kind";
const llm = attr(kindKey, "LLM");
const confirmed = { policyVersion: 1, status: "confirmed" } as const;
const excluded = { policyVersion: 1, status: "excluded" } as const;
const unproven = { policyVersion: 1, status: "unproven" } as const;

it("does not infer a call from the GenAI seed's repeated model, tokens or text", () => {
	const attributes = [
		attr("gen_ai.agent.id", "agent"),
		attr("gen_ai.request.model", "model"),
		attr("gen_ai.response.model", "model"),
		{ key: "gen_ai.usage.input_tokens", value: { intValue: "100" } },
		{ key: "gen_ai.usage.output_tokens", value: { intValue: "50" } },
		attr("gen_ai.prompt.0.content", "LLM"),
		attr("gen_ai.completion.0.content", "llm.call"),
	];
	expect(classifyModelInvocation([], 3)).toEqual(unproven);
	expect(classifyModelInvocation(attributes, 1)).toEqual(unproven);
	expect(classifyModelInvocation(attributes, 3)).toEqual(unproven);
});

it("does not confirm a bare LLM label without the supported OTLP kind", () => {
	for (const kind of [undefined, 0, 1, 2, 4, 5] as const) {
		expect(classifyModelInvocation([llm], kind)).toEqual(unproven);
	}
});

it("confirms a root-only LLM client without model, usage or parent data", () => {
	expect(classifyModelInvocation([llm], 3)).toStrictEqual(confirmed);
});

const repeated = [
	attr("agent.id", "agent"),
	attr("agent.version", "1"),
	attr("llm.model_name", "model"),
	{ key: "llm.token_count.prompt", value: { intValue: "100" } },
	{ key: "llm.token_count.completion", value: { intValue: "50" } },
	attr("input.value", "private input"),
	attr("output.value", "private output"),
];

it("keeps the OpenInference seed's INTERNAL root unproven even though both spans say LLM", () => {
	// seed_traces.py puts AGENT on the resource, not the root span.
	const attributes = Object.freeze([...repeated, llm]);
	expect(classifyModelInvocation(attributes, 1)).toStrictEqual(unproven);
	expect(classifyModelInvocation(attributes, 3)).toStrictEqual(confirmed);
});

it("excludes explicit wrappers even when they report the LLM child's usage", () => {
	for (const label of ["AGENT", "CHAIN"]) {
		const wrapper = [attr(kindKey, label), ...repeated];
		expect(classifyModelInvocation(wrapper, 1)).toStrictEqual(excluded);
		expect(classifyModelInvocation(wrapper, 3)).toStrictEqual(excluded);
	}
	expect(classifyModelInvocation([llm, ...repeated], 3)).toStrictEqual(
		confirmed,
	);
});

it("excludes known tool-family kinds from LLM evidence even on a client", () => {
	for (const label of ["TOOL", "RETRIEVER", "EMBEDDING", "RERANKER"]) {
		expect(classifyModelInvocation([attr(kindKey, label)], 3)).toEqual(
			excluded,
		);
	}
	const tool = [attr(kindKey, "TOOL"), attr("tool.name", "private tool")];
	expect(classifyModelInvocation(tool, 3)).toStrictEqual(excluded);
});

it("matches the documented case-insensitive enums without trimming or guessing", () => {
	expect(classifyModelInvocation([attr(kindKey, "lLm")], 3)).toEqual(confirmed);
	expect(classifyModelInvocation([attr(kindKey, "agent")], 1)).toEqual(
		excluded,
	);
	for (const label of ["LLM ", " LLM", "LLM\n", "generation", "future-kind"]) {
		expect(classifyModelInvocation([attr(kindKey, label)], 3)).toEqual(
			unproven,
		);
	}
});

it("rejects duplicate kind keys even if both say LLM", () => {
	expect(classifyModelInvocation([llm, llm], 3)).toEqual(unproven);
});

it("does not let either ordering hide a conflicting or invalid second kind", () => {
	for (const other of [
		attr(kindKey, "AGENT"),
		attr(kindKey, "TOOL"),
		attr(kindKey, "unknown"),
		attr(kindKey, "[REDACTED]"),
		{ key: kindKey },
	]) {
		expect(classifyModelInvocation([llm, other], 3)).toEqual(unproven);
		expect(classifyModelInvocation([other, llm], 3)).toEqual(unproven);
	}
});

it("requires one unextended top-level string identity after redaction", () => {
	const invalid: KeyValue[] = [
		{ key: kindKey },
		{ key: kindKey, value: {} },
		{ key: kindKey, value: { stringValue: null } },
		{ key: kindKey, value: { boolValue: true } },
		{ key: kindKey, value: { kvlistValue: { values: [llm] } } },
		attr(kindKey, ""),
		attr(kindKey, "[REDACTED]"),
		{ key: kindKey, value: { stringValue: "LLM", intValue: 1 } },
		{ key: kindKey, value: { stringValue: "LLM", extension: true } },
		{ ...llm, extension: true },
	];
	for (const identity of invalid) {
		expect(classifyModelInvocation([identity, ...repeated], 3)).toStrictEqual(
			unproven,
		);
	}
});

it("never fills a missing identity member from the prototype", () => {
	const inherited = Object.create({ stringValue: "LLM" });
	inherited.intValue = 1;
	for (const identity of [
		Object.create(llm),
		{ key: kindKey, value: inherited },
	]) {
		expect(classifyModelInvocation([identity], 3)).toEqual(unproven);
	}
});

it("does not let an LLM label override an unsupported or ambiguous operation", () => {
	const key = "gen_ai.operation.name";
	const operation = attr(key, "unknown-operation");
	for (const operations of [
		[operation],
		[operation, operation],
		[operation, attr(key, "other-operation")],
		[attr(key, "[REDACTED]")],
		[{ key }],
		[{ key, value: { intValue: 1 } }],
	]) {
		expect(classifyModelInvocation(operations, 3)).toStrictEqual(unproven);
		expect(classifyModelInvocation([llm, ...operations], 3)).toEqual(unproven);
		expect(classifyModelInvocation([...operations, llm], 3)).toEqual(unproven);
	}
});

for (const key of ["tool.name", "gen_ai.tool.name"]) {
	it(`treats ${key} as a conflicting identity, not a model call`, () => {
		for (const tool of [
			attr(key, "private tool"),
			attr(key, "[REDACTED]"),
			{ key },
		]) {
			expect(classifyModelInvocation([tool], 3)).toStrictEqual(unproven);
			expect(classifyModelInvocation([tool, llm], 3)).toStrictEqual(unproven);
			expect(classifyModelInvocation([llm, tool], 3)).toStrictEqual(unproven);
		}
	});
}
