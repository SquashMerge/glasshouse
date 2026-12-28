import type { OtlpAttribute } from "./observation-metadata.js";
import type { NormalizedTrace } from "./gen-ai-attrs.js";

const resourceKeys = ["bench.run_id", "bench.trial_id"] as const;
const spanKeys = [
	...resourceKeys,
	"session.id",
	"gen_ai.operation.name",
	"gen_ai.request.model",
	"tool.name",
] as const;
export const discoveryKeys = [
	"session_id",
	"agent_version",
	...resourceKeys.map((key) => `resource.${key}`),
	...spanKeys.map((key) => `attr.${key}`),
];
export const discoveryValue = /^[a-zA-Z0-9_.:@/+-]{1,128}$/;

export function stringAttribute(
	attrs: OtlpAttribute[],
	key: string,
): string | undefined {
	const matches = attrs.filter((a) => a.key === key);
	const value = matches[0]?.value;
	if (
		matches.length !== 1 ||
		!value ||
		typeof value !== "object" ||
		Object.keys(value).length !== 1 ||
		!("stringValue" in value) ||
		typeof value.stringValue !== "string"
	)
		return;
	return value.stringValue;
}

export function discoveryTokens(
	trace: NormalizedTrace,
	span: OtlpAttribute[],
	resource: OtlpAttribute[],
) {
	const tokens: string[] = [];
	const add = (key: string, value?: string) => {
		if (value && discoveryValue.test(value)) tokens.push(`${key}=${value}`);
	};
	add("session_id", trace.session_id);
	add("env", trace.env);
	add("agent_version", trace.agent_version);
	for (const key of resourceKeys)
		add(`resource.${key}`, stringAttribute(resource, key));
	for (const key of spanKeys) add(`attr.${key}`, stringAttribute(span, key));
	return tokens;
}
