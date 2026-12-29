import type { Span } from "../schemas/otlp.js";

type KeyValue = Span["attributes"][number];

type TokenCount =
	| { status: "reported"; value: number; source: string }
	| {
			status: "absent" | "invalid" | "duplicate" | "conflict";
			value: null;
			source: null;
	  };

function tokenValue(attribute: KeyValue): number | null {
	const { value } = attribute;
	if (
		!value ||
		Object.keys(attribute).some((key) => key !== "key" && key !== "value")
	)
		return null;
	const keys = Object.keys(value);
	const key = keys[0];
	if (keys.length !== 1 || (key !== "intValue" && key !== "doubleValue"))
		return null;

	let count = value[key];
	if (key === "intValue" && typeof count === "string") {
		if (!/^\d{1,19}$/.test(count)) return null;
		count = Number(count);
	}
	return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
		? count
		: null;
}

/** Reported tokens only, from one span's already-redacted attributes. */
export function normalizeTokenUsage(attributes: readonly KeyValue[]) {
	// A repeated key is ambiguous even if its copies agree. Distinct aliases
	// may agree, but never let one hide a malformed or contradictory report.
	const byKey = new Map<string, KeyValue | null>();
	for (const attribute of attributes)
		byKey.set(attribute.key, byKey.has(attribute.key) ? null : attribute);

	function read(...keys: string[]): TokenCount {
		let result: TokenCount = { status: "absent", value: null, source: null };
		for (const source of keys) {
			const attribute = byKey.get(source);
			if (attribute === undefined) continue;
			if (attribute === null)
				return { status: "duplicate", value: null, source: null };
			const value = tokenValue(attribute);
			if (value === null)
				return { status: "invalid", value: null, source: null };
			if (result.status === "absent")
				result = { status: "reported", value, source };
			else if (result.value !== value)
				return { status: "conflict", value: null, source: null };
		}
		return result;
	}

	return {
		input_tokens: read("gen_ai.usage.input_tokens", "llm.token_count.prompt"),
		output_tokens: read(
			"gen_ai.usage.output_tokens",
			"llm.token_count.completion",
		),
		cache_read_input_tokens: read(
			"gen_ai.usage.cache_read.input_tokens",
			"llm.token_count.prompt_details.cache_read",
		),
		cache_write_input_tokens: read(
			"gen_ai.usage.cache_write.input_tokens",
			"llm.token_count.prompt_details.cache_write",
		),
		reasoning_tokens: read("llm.token_count.completion_details.reasoning"),
		// Keys alone don't establish a versioned, complete input/output split.
		// Cache and reasoning counts are details, not additional tokens.
		total_tokens: read("llm.token_count.total"),
	};
}
