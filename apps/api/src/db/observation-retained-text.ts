import type { NormalizedTrace } from "./gen-ai-attrs.js";
import type { OtlpAttribute } from "./observation-metadata.js";
import { boundRetainedText } from "./retained-text-evidence.js";
import { stringAttribute } from "./trace-discovery.js";
import { boundText } from "./trace-payload-bounds.js";

const inputKeys = ["gen_ai.prompt.0.content", "input.value"];
const outputKeys = ["gen_ai.completion.0.content", "output.value"];
export const textEvidenceKeys: ReadonlySet<string> = new Set([
	...inputKeys,
	...outputKeys,
]);

const nonStringFields = new Set([
	"boolValue",
	"intValue",
	"doubleValue",
	"bytesValue",
	"arrayValue",
	"kvlistValue",
]);

function selectedString(attributes: OtlpAttribute[], keys: string[]) {
	for (const key of keys) {
		const matches = attributes.filter((a) => a.key === key);
		const source = matches[0];
		if (!source) continue;
		if (
			matches.length !== 1 ||
			Object.keys(source).some((field) => field !== "key" && field !== "value")
		)
			return;

		// Only an unset or sanitized non-string AnyValue lets normalizeSpan
		// reach the next alias. A rejected string isn't proof of absence.
		const { value } = source;
		if (value == null) continue;
		if (typeof value !== "object" || Array.isArray(value)) return;
		if ("stringValue" in value) return stringAttribute(matches, key);
		const fields = Object.keys(value);
		if (fields.length === 0) continue;
		if (fields.length !== 1 || !nonStringFields.has(fields[0]!)) return;
	}
}

export function boundObservationText(
	trace: Pick<NormalizedTrace, "input_text" | "output_text">,
	attributes: OtlpAttribute[],
	removedKeys: ReadonlySet<string>,
	allText: boolean,
) {
	function clip(text: string, keys: string[]) {
		// normalizeSpan defaults missing strings to "". Require an unambiguous
		// surviving source, and never promote an alias after a removal.
		if (
			allText ||
			keys.some((key) => removedKeys.has(key)) ||
			selectedString(attributes, keys) !== text
		)
			return { ...boundText(text), evidence: null };

		const retained = boundRetainedText({ kind: "observed", text })!;
		const { originalBytes, retainedBytes, clipped } = retained;
		return {
			value: retained.text,
			truncated: clipped === true,
			evidence: { originalBytes, retainedBytes, clipped },
		};
	}
	return {
		input: clip(trace.input_text, inputKeys),
		output: clip(trace.output_text, outputKeys),
	};
}

type Evidence = ReturnType<typeof boundObservationText>["input"]["evidence"];
export type ObservationRetainedText = { input: Evidence; output: Evidence };

export function retainedTextColumns(
	evidence?: ObservationRetainedText,
): Record<string, number | boolean | null> {
	if (!evidence) return {};
	const { input, output } = evidence;
	return {
		retained_text_version: 1,
		input_pre_clip_bytes: input?.originalBytes ?? null,
		input_retained_bytes: input?.retainedBytes ?? null,
		input_retention_clipped: input?.clipped ?? null,
		output_pre_clip_bytes: output?.originalBytes ?? null,
		output_retained_bytes: output?.retainedBytes ?? null,
		output_retention_clipped: output?.clipped ?? null,
	};
}
