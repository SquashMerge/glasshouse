import { expect, test } from "bun:test";
import {
	externalRevisionStatus,
	revisionStatusQuery,
} from "../../src/schemas/external-revision-status.js";

const selector = {
	suite: "Suite",
	scenario: "Cold",
	arm: "v1",
	build: "Build.1",
};
const version = "revision-status.v1";

test("revision status preserves the exact public label alphabet and case", () => {
	const query = { version, ...selector } as const;
	expect(revisionStatusQuery.parse(query)).toEqual(query);
	for (const key of Object.keys(selector)) {
		expect(
			revisionStatusQuery.safeParse({ ...query, [key]: "z".repeat(48) })
				.success,
		).toBe(true);
		for (const value of [
			null,
			undefined,
			"",
			" build",
			"a/b",
			"sk-synthetic",
			"a".repeat(49),
			"1".repeat(32),
		])
			expect(
				revisionStatusQuery.safeParse({ ...query, [key]: value }).success,
			).toBe(false);
	}
});

test("revision recording cannot expose extra evidence or contradictory seal state", () => {
	const id = "aaaaaaaa-aaaa-4000-8000-000000000001";
	const now = "2026-01-01T00:00:00.123Z";
	const run = {
		run_id: id,
		created_at: now,
		sealed_at: now,
		arm_planned: false,
	};
	const result = {
		version,
		project_id: id,
		source: "client_reported",
		selector,
		status: "sealed_complete",
		run,
	} as const;
	expect(externalRevisionStatus.parse(result)).toEqual(result);
	for (const fields of [
		{ status: "uploading" },
		{ status: "no_match" },
		{ status: "passed" },
		{ run: null },
		{ run: { ...run, sealed_at: null } },
		{ run: { ...run, arm_planned: null } },
		{ run: { ...run, retry_key: "key" } },
		{ run: { ...run, created_at: "invalid" } },
		{ source: "managed" },
		{ organization_id: id },
		{ attempts: [] },
		{ message: "detail" },
	])
		expect(
			externalRevisionStatus.safeParse({ ...result, ...fields }).success,
		).toBe(false);
});
