import { expect, it } from "bun:test";
import { boundRetainedText } from "../../src/db/retained-text-evidence.js";
import { MAX_RETAINED_TEXT_BYTES } from "../../src/db/trace-payload-bounds.js";

it("distinguishes an observed empty string from unavailable or redacted text", () => {
	expect(boundRetainedText({ kind: "observed", text: "" })).toEqual({
		kind: "retained",
		text: "",
		originalBytes: 0,
		retainedBytes: 0,
		clipped: false,
	});
	for (const kind of ["unavailable", "redacted"] as const) {
		expect(boundRetainedText({ kind })).toBeNull();
		const unexpected = { kind, text: "not approved", originalBytes: 123 };
		expect(boundRetainedText(unexpected)).toBeNull();
	}
});

it("retains a complete multibyte code point exactly at the byte ceiling", () => {
	expect(MAX_RETAINED_TEXT_BYTES).toBe(8192);
	const text = `${"a".repeat(8188)}😀`;
	const result = boundRetainedText({ kind: "observed", text });
	expect(result).toEqual({
		kind: "retained",
		text,
		originalBytes: 8192,
		retainedBytes: 8192,
		clipped: false,
	});
	expect(boundRetainedText(result!)).toEqual(result);
});

it("clips before a split emoji and preserves first-bound evidence on repeat", () => {
	const prefix = "a".repeat(8191);
	const result = boundRetainedText({ kind: "observed", text: `${prefix}😀` });
	expect(result?.originalBytes).toBe(8195);
	expect(result?.retainedBytes).toBe(8191);
	expect(result?.clipped).toBe(true);
	expect(result?.text).toBe(prefix);
	expect(boundRetainedText(result!)).toEqual(result);
});

it("preserves the largest possible code-point gap at a repeated bound", () => {
	const prefix = "a".repeat(8189);
	const result = boundRetainedText({ kind: "observed", text: `${prefix}😀` });
	expect(result?.text).toBe(prefix);
	expect(result?.originalBytes).toBe(8193);
	expect(boundRetainedText(result!)).toEqual(result);
});

it("does not reconstruct an upstream or historical original from a prefix", () => {
	for (const kind of ["upstream_unknown", "historical"] as const) {
		const result = boundRetainedText({ kind, text: "界" });
		expect(result).toEqual({
			kind: "retained",
			text: "界",
			originalBytes: null,
			retainedBytes: 3,
			clipped: null,
		});
		expect(boundRetainedText(result!)).toEqual(result);
		const oversized = boundRetainedText({ kind, text: "b".repeat(9000) });
		expect(oversized?.text).toBe("b".repeat(8192));
		expect(oversized?.retainedBytes).toBe(8192);
		expect(oversized?.originalBytes).toBeNull();
		expect(oversized?.clipped).toBe(true);
		expect(boundRetainedText(oversized!)).toEqual(oversized);
	}
});

it("preserves positive historical clipping but not a legacy false default", () => {
	for (const retainedTruncated of [true, false]) {
		const result = boundRetainedText({
			kind: "historical",
			text: "prefix",
			retainedTruncated,
		});
		expect(result?.originalBytes).toBeNull();
		expect(result?.clipped).toBe(retainedTruncated ? true : null);
		expect(boundRetainedText(result!)).toEqual(result);
	}
});

it("rejects inconsistent retained measurements instead of promoting them", () => {
	const short = {
		kind: "retained",
		text: "界",
		originalBytes: 3,
		retainedBytes: 3,
		clipped: false,
	} as const;
	const full = {
		kind: "retained",
		text: "a".repeat(8192),
		originalBytes: 8193,
		retainedBytes: 8192,
		clipped: true,
	} as const;
	for (const evidence of [
		{ ...short, retainedBytes: 1 },
		{ ...short, originalBytes: null },
		{ ...short, originalBytes: -1 },
		{ ...short, originalBytes: 4 },
		{ ...short, clipped: true },
		{ ...short, clipped: null },
		{ ...short, clipped: true, originalBytes: 8193 },
		{ ...full, originalBytes: 8192 },
		{ ...full, originalBytes: 8193.5 },
		{ ...full, originalBytes: Number.MAX_SAFE_INTEGER + 1 },
		{ ...full, text: "a".repeat(8193), retainedBytes: 8193 },
	]) {
		expect(() => boundRetainedText(evidence)).toThrow(RangeError);
	}
});
