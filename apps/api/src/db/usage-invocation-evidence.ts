import type { Span } from "../schemas/otlp.js";

type KeyValue = Span["attributes"][number];
const CLIENT = 3;

type InvocationEvidence = {
	policyVersion: 1;
	status: "confirmed" | "excluded" | "unproven";
};

/** One span's redacted attributes and OTLP kind, not proof of an independent request. */
export function classifyModelInvocation(
	attributes: readonly KeyValue[],
	spanKind: Span["kind"],
): InvocationEvidence {
	const unproven = { policyVersion: 1, status: "unproven" } as const;
	let identity: KeyValue | undefined;
	let hasToolName = false;
	for (const attribute of attributes) {
		// No pinned producer establishes a GenAI operation label for this policy.
		if (attribute.key === "gen_ai.operation.name") return unproven;
		if (attribute.key === "tool.name" || attribute.key === "gen_ai.tool.name")
			hasToolName = true;
		if (attribute.key !== "openinference.span.kind") continue;
		if (identity) return unproven;
		identity = attribute;
	}

	if (!identity?.value) return unproven;
	const keys = Object.keys(identity);
	const fields = Object.keys(identity.value);
	if (
		keys.length !== 2 ||
		!keys.includes("key") ||
		!keys.includes("value") ||
		fields.length !== 1 ||
		fields[0] !== "stringValue" ||
		typeof identity.value.stringValue !== "string"
	)
		return unproven;

	const kind = identity.value.stringValue;
	if (/^(agent|chain|tool|retriever|embedding|reranker)$/i.test(kind))
		return { policyVersion: 1, status: "excluded" };
	// seed_traces.py labels both the INTERNAL wrapper and CLIENT call LLM.
	if (/^llm$/i.test(kind) && spanKind === CLIENT && !hasToolName)
		return { policyVersion: 1, status: "confirmed" };
	return unproven;
}
