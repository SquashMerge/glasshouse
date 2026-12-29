import type { ObservationUsage } from "./observation-usage.js";
import { MAX_RETAINED_TEXT_BYTES } from "./trace-payload-bounds.js";

export const invocationStates = ["unproven", "excluded", "confirmed"] as const;
export const missingTokenStates = [
	"absent",
	"invalid",
	"duplicate",
	"conflict",
] as const;
export const tokenSources = {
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
} as const satisfies Record<keyof ObservationUsage["facts"], readonly string[]>;

type Field = keyof typeof tokenSources;
export const tokenFields = Object.keys(tokenSources) as Field[];

// The order is also the final, REST-only tie breaker after the old detail tuple.
export const usageEvidenceColumns = [
	"usage_version",
	"usage_invocation",
	...tokenFields.flatMap(
		(field) => [`usage_${field}_state`, `usage_${field}`] as const,
	),
] as const;
export const observationEvidenceColumns = [
	...usageEvidenceColumns,
	"retained_text_version",
	"input_pre_clip_bytes",
	"input_retained_bytes",
	"input_retention_clipped",
	"output_pre_clip_bytes",
	"output_retained_bytes",
	"output_retention_clipped",
] as const;

export type ObservationEvidenceRow = Partial<
	Record<(typeof observationEvidenceColumns)[number], unknown>
>;
type TokenFact =
	| { status: (typeof missingTokenStates)[number] }
	| {
			status: "reported";
			count: number;
			source: (typeof tokenSources)[Field][number];
	  };

export function readUsage(row: ObservationEvidenceRow) {
	if (row.usage_version !== 1) return;
	const invocation = invocationStates.find(
		(value) => value === row.usage_invocation,
	);
	if (!invocation) return;
	const facts = {} as Record<Field, TokenFact>;
	for (const field of tokenFields) {
		const state = row[`usage_${field}_state`];
		const raw = row[`usage_${field}`];
		const status = missingTokenStates.find((value) => value === state);
		if (status && raw === null) {
			facts[field] = { status };
			continue;
		}
		const source = tokenSources[field].find((value) => value === state);
		// JSONEachRow can quote UInt64s. Never coerce null, blanks or exponents.
		const count =
			typeof raw === "string" && /^(0|[1-9]\d{0,15})$/.test(raw)
				? Number(raw)
				: raw;
		if (
			!source ||
			typeof count !== "number" ||
			!Number.isSafeInteger(count) ||
			count < 0
		)
			return;
		facts[field] = { status: "reported", count, source };
	}
	return { schema_version: 1 as const, invocation, ...facts };
}

function readText(row: ObservationEvidenceRow, field: "input" | "output") {
	const before = row[`${field}_pre_clip_bytes`];
	const retained = row[`${field}_retained_bytes`];
	const clipped = row[`${field}_retention_clipped`];
	if (
		typeof before !== "number" ||
		!Number.isInteger(before) ||
		before < 0 ||
		before > 4_294_967_295 ||
		typeof retained !== "number" ||
		!Number.isInteger(retained) ||
		retained < 0 ||
		retained > MAX_RETAINED_TEXT_BYTES ||
		typeof clipped !== "boolean" ||
		(clipped
			? before <= MAX_RETAINED_TEXT_BYTES ||
				retained < MAX_RETAINED_TEXT_BYTES - 3
			: before !== retained)
	)
		return null;
	return { pre_clip_bytes: before, retained_bytes: retained, clipped };
}

export function presentObservationEvidence(row: ObservationEvidenceRow) {
	const usage = readUsage(row);
	const retained_text =
		row.retained_text_version === 1
			? {
					schema_version: 1 as const,
					input: readText(row, "input"),
					output: readText(row, "output"),
				}
			: undefined;
	return {
		...(usage ? { usage } : {}),
		...(retained_text ? { retained_text } : {}),
	};
}
