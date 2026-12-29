import {
	boundText,
	MAX_RETAINED_TEXT_BYTES,
	utf8ByteLength,
} from "./trace-payload-bounds.js";

type RetainedText = {
	kind: "retained";
	text: string;
	originalBytes: number | null;
	retainedBytes: number;
	clipped: boolean | null;
};

type TextSource =
	| { kind: "unavailable" | "redacted" }
	| { kind: "observed" | "upstream_unknown"; text: string }
	| { kind: "historical"; text: string; retainedTruncated?: boolean }
	| RetainedText;

function consistentOrigin({
	originalBytes,
	retainedBytes,
	clipped,
}: RetainedText): boolean {
	if (originalBytes === null) return clipped === null || clipped === true;
	if (!Number.isSafeInteger(originalBytes)) return false;
	if (clipped === false) return originalBytes === retainedBytes;
	// A four-byte code point can leave at most three unused bytes.
	return (
		clipped === true &&
		originalBytes > MAX_RETAINED_TEXT_BYTES &&
		retainedBytes >= MAX_RETAINED_TEXT_BYTES - 3
	);
}

/** Only pass policy-approved text. Mark a removed or replaced value redacted,
 * not observed: even its pre-redaction length is unavailable. */
export function boundRetainedText(source: TextSource): RetainedText | null {
	if (
		source.kind !== "observed" &&
		source.kind !== "upstream_unknown" &&
		source.kind !== "historical" &&
		source.kind !== "retained"
	)
		return null;

	const { value: text, truncated } = boundText(source.text);
	const retainedBytes = utf8ByteLength(text);
	if (source.kind === "retained") {
		if (
			truncated ||
			source.retainedBytes !== retainedBytes ||
			!consistentOrigin(source)
		)
			throw new RangeError("Inconsistent retained text evidence");
		const { originalBytes, clipped } = source;
		return { kind: "retained", text, originalBytes, retainedBytes, clipped };
	}

	if (source.kind === "observed") {
		return {
			kind: "retained",
			text,
			originalBytes: truncated ? utf8ByteLength(source.text) : retainedBytes,
			retainedBytes,
			clipped: truncated,
		};
	}

	// Legacy false is also the storage default, not proof of a complete value.
	const previouslyClipped =
		source.kind === "historical" && source.retainedTruncated === true;
	return {
		kind: "retained",
		text,
		originalBytes: null,
		retainedBytes,
		clipped: truncated || previouslyClipped ? true : null,
	};
}
