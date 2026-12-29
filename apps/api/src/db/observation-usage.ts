import type { Span } from "../schemas/otlp.js";
import { classifyModelInvocation } from "./usage-invocation-evidence.js";
import { normalizeTokenUsage } from "./usage-normalization.js";

type Field = keyof ReturnType<typeof normalizeTokenUsage>;
const sources = {
	input_tokens: ["gen_ai.usage.input_tokens", "llm.token_count.prompt"],
	output_tokens: ["gen_ai.usage.output_tokens", "llm.token_count.completion"],
	cache_read_input_tokens: [
		"gen_ai.usage.cache_read.input_tokens",
		"llm.token_count.prompt_details.cache_read",
	],
	cache_write_input_tokens: [
		"gen_ai.usage.cache_write.input_tokens",
		"llm.token_count.prompt_details.cache_write",
	],
	reasoning_tokens: ["llm.token_count.completion_details.reasoning"],
	total_tokens: ["llm.token_count.total"],
} as const satisfies Record<Field, readonly string[]>;
const fields = Object.keys(sources) as Field[];
const invocationKeys = [
	"openinference.span.kind",
	"gen_ai.operation.name",
	"tool.name",
	"gen_ai.tool.name",
];
export const usageEvidenceKeys: ReadonlySet<string> = new Set([
	...Object.values(sources).flat(),
	...invocationKeys,
]);

type Source = (typeof sources)[Field][number];
type Status = ReturnType<typeof normalizeTokenUsage>[Field]["status"];
type StoredFact =
	| { state: Source; count: number }
	| { state: Exclude<Status, "reported">; count: null };

export function observationUsage(
	span: Pick<Span, "attributes" | "kind">,
	removedKeys: ReadonlySet<string>,
) {
	const counts = normalizeTokenUsage(span.attributes);
	const invocation = classifyModelInvocation(span.attributes, span.kind);
	// Dropping a contradictory marker must not turn ambiguity into confirmation.
	if (
		invocation.status === "confirmed" &&
		invocationKeys.some((key) => removedKeys.has(key))
	)
		invocation.status = "unproven";
	const facts = {} as Record<Field, StoredFact>;
	for (const field of fields) {
		const fact = counts[field];
		// Removing an invalid or conflicting alias must not promote its sibling.
		if (sources[field].some((key) => removedKeys.has(key)))
			facts[field] = { state: "absent", count: null };
		else if (fact.status !== "reported")
			facts[field] = { state: fact.status, count: null };
		else {
			const source = sources[field].find((key) => key === fact.source);
			facts[field] = source
				? { state: source, count: fact.value }
				: { state: "invalid", count: null };
		}
	}
	return { facts, invocation };
}

export type ObservationUsage = ReturnType<typeof observationUsage>;

export function usageColumns(usage?: ObservationUsage) {
	const columns: Record<string, number | string | null> = {};
	if (!usage) return columns;
	columns.usage_version = usage.invocation.policyVersion;
	columns.usage_invocation = usage.invocation.status;
	for (const field of fields) {
		const fact = usage.facts[field];
		columns[`usage_${field}`] = fact.count;
		columns[`usage_${field}_state`] = fact.state;
	}
	return columns;
}
