import { afterEach, expect, it, vi } from "vitest";
import {
	checkRevision,
	comparisonFor,
	publicLabel,
	readHistory,
	type HistoryPage,
	type HistorySelection,
} from "../../src/lib/external-history";

const project = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const candidate = "00000000-0000-4000-8000-000000000003";
const time = "2026-10-01T08:00:00.000Z";
const signal = new AbortController().signal;
const selection: HistorySelection = {
	baseline: {
		run_id: id,
		arm: "control",
		build: "b1",
		state: "sealed_complete",
		sealed_at: time,
	},
	metric: {
		name: "latency",
		version: "v2",
		role: "performance",
		direction: "lower",
		aggregation: "median",
		type: "numeric",
		unit: "ms",
	},
	suite: "routing",
	scenario: "support",
	candidate_arm: "pilot",
	build: "B2",
};
const coverage = {
	planned: 2,
	observed: 2,
	eligible: 2,
	excluded: 0,
	missing: 0,
	failed: 0,
	unavailable: 0,
};
const summary = {
	true_count: null,
	rate: null,
	median: 0,
	mean: 0,
	p25: 0,
	p75: 0,
	p90: 0,
	descriptive_wilson_95: null,
};
const baseline = {
	...selection.baseline,
	coverage,
	denominator: 2,
	distinct_items: 1,
	omitted: 0,
	reasons: [],
	compatibility: "compatible" as const,
	summary,
};
const point = { ...baseline, run_id: candidate, arm: "pilot", build: "B2" };
const selector = {
	suite: "routing",
	scenario: "support",
	candidate_arm: "pilot",
	build: "B2",
	limit: 4,
};
const common = { project_id: project, source: "client_reported" as const };
const page: HistoryPage = {
	...common,
	version: "history.v1",
	selector,
	baseline,
	metric: selection.metric,
	points: [point],
	scanned_seals: 4,
	next_cursor: "older",
};
function respond(data: unknown, status = 200) {
	const mock = vi
		.fn<typeof fetch>()
		.mockResolvedValue(Response.json(data, { status }));
	vi.stubGlobal("fetch", mock);
	return mock;
}
afterEach(() => vi.unstubAllGlobals());
it("sends only exact selectors to the same-origin read, with cancellation", async () => {
	const mock = respond(page);
	await expect(
		readHistory(project, selection, "before", signal),
	).resolves.toEqual(page);
	const [url, init] = mock.mock.calls[0]!;
	expect(url).toBe(
		`/v1/external-evaluation-runs/history?project_id=${project}`,
	);
	expect(init).toMatchObject({
		method: "POST",
		cache: "no-store",
		credentials: "same-origin",
		signal,
	});
	expect(JSON.parse(String(init!.body))).toEqual({
		version: "history.v1",
		baseline: { run_id: id, arm: "control" },
		metric: "latency",
		candidate_arm: "pilot",
		build: "B2",
		limit: 4,
		cursor: "before",
	});
	expect(new Headers(init!.headers).has("Idempotency-Key")).toBe(false);
});
it.each([
	{ project_id: candidate },
	{ source: "managed" },
	{ version: "history.v2" },
	{ extra: true },
	{ scanned_seals: 0 },
	{ scanned_seals: 1 },
	{ scanned_seals: 5 },
	{ next_cursor: "before" },
	{ next_cursor: "?" },
	...[
		{ suite: "other" },
		{ scenario: "other" },
		{ candidate_arm: "Pilot" },
		{ build: "b2" },
		{ build: null },
		{ limit: 3 },
		{ cursor: "old" },
	].map((p) => ({ selector: { ...selector, ...p } })),
	...[
		{ name: "other" },
		{ unit: "s" },
		{ version: "v3" },
		{ role: "cost" },
		{ aggregation: "rate" },
		{ type: "boolean" },
		{ direction: "higher" },
	].map((p) => ({ metric: { ...selection.metric, ...p } })),
	...[
		{ run_id: candidate },
		{ arm: "alt" },
		{ build: "other" },
		{ sealed_at: "2026-10-02T08:00:00.000Z" },
		{ state: "sealed_partial", reasons: ["partial"] },
	].map((p) => ({ baseline: { ...baseline, ...p } })),
	{ points: [point, point] },
	{
		points: [
			point,
			{ ...point, run_id: project, sealed_at: "2026-10-02T08:00:00.000Z" },
		],
	},
	...[
		{ arm: "other" },
		{ build: "b2" },
		{ state: "uploading" },
		{ run_id: "bad" },
		{ sealed_at: "2026-02-29T08:00:00.000Z" },
		{ attempts: [] },
		{ denominator: 0 },
		{ omitted: 1 },
		{ distinct_items: 3 },
		{ coverage: { ...coverage, failed: 1 } },
		{
			coverage: { ...coverage, planned: 3, observed: 3, excluded: 1 },
			compatibility: "incompatible",
			summary: null,
			reasons: ["scorer"],
		},
		{ reasons: ["partial"] },
		{ compatibility: "incompatible", reasons: ["host"] },
		{ compatibility: "incompatible", summary: null, reasons: ["same_build"] },
		{ summary: null },
		{ summary: { ...summary, median: null } },
		{ summary: { ...summary, median: "0" } },
		{ summary: { ...summary, p25: 1 } },
		{
			summary: {
				...summary,
				median: Number.MAX_VALUE,
				p75: Number.MAX_VALUE,
				p90: Number.MAX_VALUE,
			},
		},
		{ summary: { ...summary, rate: 0 } },
		{ summary: { ...summary, frequencies: [] } },
	].map((p) => ({ points: [{ ...point, ...p }] })),
])("rejects inconsistent history %j", async (patch) => {
	respond({ ...page, ...patch });
	await expect(
		readHistory(project, selection, "before", signal),
	).rejects.toThrow();
});
it("never appends to a different selector or continues past exhaustion", async () => {
	respond({ ...page, points: [], next_cursor: null });
	for (const previous of [
		{ ...page, selector: { ...selector, build: null } },
		{ ...page, project_id: candidate },
		{ ...page, metric: { ...selection.metric, version: "other" } },
		{ ...page, next_cursor: null },
		{ ...page, next_cursor: "different" },
	]) {
		await expect(
			readHistory(project, selection, "older", signal, [previous]),
		).rejects.toThrow();
	}
});
it("binds immutable baseline, seal order, unique IDs and continuing cursors across empty windows", async () => {
	const middle = { ...page, points: [], next_cursor: "last" };
	respond(middle);
	await expect(
		readHistory(project, selection, "older", signal, [page]),
	).resolves.toEqual(middle);
	for (const patch of [
		{ next_cursor: "older" },
		{ baseline: { ...baseline, distinct_items: 2 } },
		{ points: [point] },
	]) {
		respond({ ...middle, next_cursor: null, ...patch });
		await expect(
			readHistory(project, selection, "last", signal, [page, middle]),
		).rejects.toThrow();
	}
	respond({
		...page,
		points: [{ ...point, run_id: project }],
		next_cursor: null,
	});
	await expect(
		readHistory(project, selection, "last", signal, [page, middle]),
	).resolves.toMatchObject({ next_cursor: null });
});
it("preserves true zero and an absent boolean rate as different observations", async () => {
	const metric = {
		...selection.metric,
		type: "boolean",
		unit: null,
		direction: "higher",
		aggregation: "rate",
	} as const;
	const stats = {
		...summary,
		mean: null,
		median: null,
		p25: null,
		p75: null,
		p90: null,
		true_count: 0,
		rate: 0,
	};
	const noValues = {
		...point,
		denominator: 0,
		omitted: 2,
		distinct_items: 0,
		summary: { ...stats, rate: null },
	};
	const result = {
		...page,
		metric,
		baseline: { ...baseline, summary: stats },
		points: [noValues],
	};
	respond(result);
	await expect(
		readHistory(project, { ...selection, metric }, undefined, signal),
	).resolves.toEqual(result);
	respond({ ...result, points: [{ ...noValues, summary: stats }] });
	await expect(
		readHistory(project, { ...selection, metric }, undefined, signal),
	).rejects.toThrow();
});
it("only hands complete, compatible, fully supplied different builds to Compare", () => {
	expect(comparisonFor(page, point)).toEqual({
		version: "comparison.v1",
		metric: "latency",
		baseline: { run_id: id, arm: "control" },
		candidates: [{ run_id: candidate, arm: "pilot" }],
	});
	for (const p of [
		{ ...point, build: "b1" },
		{
			...point,
			compatibility: "incompatible" as const,
			summary: null,
			reasons: ["host"],
		},
		{ ...point, state: "sealed_partial" as const },
		{ ...point, denominator: 0 },
		{
			...point,
			denominator: 1,
			coverage: { ...coverage, eligible: 1, excluded: 1 },
		},
	])
		expect(comparisonFor(page, p)).toBeUndefined();
	expect(
		comparisonFor(
			{ ...page, baseline: { ...baseline, denominator: 1 } },
			point,
		),
	).toBeUndefined();
	expect(
		comparisonFor(
			{ ...page, metric: { ...page.metric, direction: "unordered" } },
			point,
		),
	).toBeUndefined();
});
const revision = {
	suite: "routing",
	scenario: "support",
	arm: "pilot",
	build: "B2",
};
const run = {
	run_id: candidate,
	created_at: time,
	sealed_at: null,
	arm_planned: false,
};
const recording = {
	...common,
	version: "revision-status.v1",
	selector: revision,
	status: "uploading",
	run,
};
it.each([
	{ project_id: id },
	{ source: "other" },
	{ version: "v2" },
	{ extra: true },
	{ status: "no_match" },
	{ status: "indeterminate" },
	{ status: "sealed_partial" },
	{ run: null },
	...[
		{ arm: "other" },
		{ build: "b2" },
		{ scenario: "unknown" },
		{ suite: "other" },
		{ metric: "other" },
	].map((p) => ({ selector: { ...revision, ...p } })),
	...[
		{ arm_planned: 0 },
		{ created_at: "invalid" },
		{ sealed_at: time },
		{ run_id: "x" },
		{ attempts: [] },
	].map((p) => ({ run: { ...run, ...p } })),
])("rejects inconsistent recording status %j", async (patch) => {
	respond({ ...recording, ...patch });
	await expect(checkRevision(project, revision, signal)).rejects.toThrow();
});
it("does not infer absence or accept a malformed cancellation", async () => {
	respond({ status: "indeterminate", retryable: true }, 503);
	await expect(checkRevision(project, revision, signal)).rejects.toMatchObject({
		code: "INDETERMINATE",
	});
	respond({ ...recording, status: "no_match", run: null }, 503);
	await expect(checkRevision(project, revision, signal)).rejects.toThrow(
		"Unexpected external evidence",
	);
	const mock = respond(recording);
	await expect(checkRevision(project, revision, signal)).resolves.toEqual(
		recording,
	);
	expect(JSON.parse(String(mock.mock.calls[0]![1]!.body))).toEqual({
		version: "revision-status.v1",
		...revision,
	});
});
it("does not trim, truncate or transmit invalid labels", async () => {
	const mock = respond(recording);
	for (const build of [
		"",
		" B2",
		"B2 ",
		".b2",
		"B".repeat(49),
		"b".repeat(32),
		"private-key",
	]) {
		expect(publicLabel(build)).toBe(false);
		await expect(
			checkRevision(project, { ...revision, build }, signal),
		).rejects.toThrow();
	}
	expect(mock).not.toHaveBeenCalled();
});
