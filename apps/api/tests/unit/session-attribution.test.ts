import { expect, test } from "bun:test";
import {
	sessionAttribution,
	sessionClaim,
} from "../../src/db/session-attribution.js";

const dot = { key: "session.id", value: { stringValue: "Case+A" } };
const alias = { ...dot, key: "session_id" };
const normalized = "session_id=Case+A";
const projected = "attr.session.id=Case+A";
const claim = sessionClaim({ attributes: [dot] }, [dot]);
const absent = sessionClaim(undefined, []);

test("only top-level keys count; only the same permitted source supplies a value", () => {
	const source = {
		attributes: [
			{ key: "nested", value: { kvlistValue: { values: [alias] } } },
			{ key: "session.id", value: { stringValue: "Original" } },
		],
	};
	const permitted = sessionClaim(source, [dot]);
	expect(permitted).toEqual(claim);
	expect(
		sessionAttribution(permitted, absent, [normalized, projected], false),
	).toBe("span_dot");
	expect(sessionAttribution(absent, permitted, [normalized], false)).toBe(
		"resource_dot",
	);
	for (const removed of [
		sessionClaim(source, []),
		sessionClaim(source, [alias]),
	]) {
		expect(sessionAttribution(removed, claim, [normalized], false)).toBe(
			"unattributed",
		);
		expect(
			sessionAttribution(claim, removed, [normalized, projected], false),
		).toBe("unattributed");
	}
});

test("an attested span requires exact agreement with both discovery projections", () => {
	for (const tokens of [
		[],
		[normalized],
		[projected],
		[normalized, projected, projected],
		[normalized, normalized, projected],
		[normalized, projected, "session_id="],
		[normalized, "attr.session.id=case+A"],
		["session_id=case+A", projected],
	])
		expect(sessionAttribution(claim, absent, tokens, false)).toBe(
			"unattributed",
		);
	expect(
		sessionAttribution(absent, claim, [normalized, projected], false),
	).toBe("unattributed");
	expect(sessionAttribution(claim, absent, [normalized, projected], true)).toBe(
		"unattributed",
	);
});

test("permitted AnyValues must be single-member discovery strings", () => {
	const source = { attributes: [alias] };
	for (const value of [
		undefined,
		{},
		{ intValue: 1 },
		{ stringValue: "Case+A", extension: true },
		{ stringValue: "" },
		{ stringValue: "x\n" },
		{ stringValue: "x".repeat(129) },
	]) {
		const invalid = sessionClaim(source, [{ key: alias.key, value }]);
		expect(invalid).toBe("uncertain");
	}
	const stringValue = "A_.:@/+-".padEnd(128, "z");
	const valid = sessionClaim(source, [
		{ key: alias.key, value: { stringValue } },
	]);
	expect(
		sessionAttribution(absent, valid, [`session_id=${stringValue}`], false),
	).toBe("resource_underscore");
});
