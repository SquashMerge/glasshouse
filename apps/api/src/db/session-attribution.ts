import type { OtlpAttribute } from "./observation-metadata.js";
import { discoveryValue, stringAttribute } from "./trace-discovery.js";

export type SessionAttribution =
	| "unattributed"
	| "span_dot"
	| "span_underscore"
	| "resource_dot"
	| "resource_underscore";

type SessionClaim =
	"absent" | "uncertain" | { key: "session.id" | "session_id"; value: string };

type AttributeSource = {
	attributes?: { key: string }[];
	dropped_attributes_count?: number;
};

export function sessionClaim(
	source: AttributeSource | undefined,
	permitted: OtlpAttribute[],
): SessionClaim {
	if (source?.dropped_attributes_count) return "uncertain";
	// Original keys can veto fallback, but only policy-permitted values qualify.
	let key: "session.id" | "session_id" | undefined;
	for (const attribute of source?.attributes ?? []) {
		if (attribute.key !== "session.id" && attribute.key !== "session_id")
			continue;
		if (key) return "uncertain";
		key = attribute.key;
	}
	if (!key) return "absent";
	const value = stringAttribute(permitted, key);
	return value && discoveryValue.test(value) ? { key, value } : "uncertain";
}

export function sessionAttribution(
	span: SessionClaim,
	resource: SessionClaim,
	discovery: string[],
	allText: boolean,
): SessionAttribution {
	if (allText || (span !== "absent" && resource !== "absent"))
		return "unattributed";
	const claim = span === "absent" ? resource : span;
	if (claim === "absent" || claim === "uncertain") return "unattributed";
	const dot = claim.key === "session.id";
	const normalized = discovery.filter((t) => t.startsWith("session_id="));
	const projected = discovery.filter((t) => t.startsWith("attr.session.id="));
	if (normalized.length !== 1 || normalized[0] !== `session_id=${claim.value}`)
		return "unattributed";
	if (span !== "absent" && dot) {
		return projected.length === 1 &&
			projected[0] === `attr.session.id=${claim.value}`
			? "span_dot"
			: "unattributed";
	}
	if (projected.length) return "unattributed";
	if (span !== "absent") return "span_underscore";
	return dot ? "resource_dot" : "resource_underscore";
}
