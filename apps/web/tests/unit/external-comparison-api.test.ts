import { afterEach, expect, it, vi } from "vitest";
import { compareExternalRuns, getBaselineMetrics } from "../../src/lib/api";

const project = "project";
const signal = new AbortController().signal;
const baseline = { run_id: "run", arm: "control" };
const candidates = [
	{ run_id: "run", arm: "pilot" },
	{ run_id: "second", arm: "pilot" },
];
const selection = {
	version: "comparison.v1",
	metric: "exact",
	baseline,
	candidates,
} as const;
const target = {
	...baseline,
	item_key: "address",
	trial_index: 0,
	attempt_index: 0,
};
const attempt = { ...target, trace: null };
const trial = {
	arm: "control",
	item_key: "address",
	category: "orders",
	trial_index: 0,
	latest_attempt_index: 3,
	attempts: [{ ...attempt, attempt_index: 3 }, attempt],
};
const evidence = { run_id: "run", trial };
const request = { ...selection, view: "evidence", target } as const;
const result = {
	...selection,
	project_id: project,
	source: "client_reported",
	view: "evidence",
	rows: [],
	next_cursor: null,
	evidence,
	baseline: { ...baseline, state: "sealed_complete" },
	candidates: candidates.map((s) => ({ ...s, state: "sealed_partial" })),
};
function respond(body: unknown) {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));
}
afterEach(() => vi.unstubAllGlobals());
it.each([
	["Project", { project_id: "other" }],
	["metric", { metric: "other" }],
	["source", { source: "other" }],
	["version", { version: "other" }],
	["view", { view: "summary" }],
	["order", { candidates: [...result.candidates].reverse() }],
	["upload", { baseline: { ...result.baseline, state: "uploading" } }],
	["other run", { evidence: { ...evidence, run_id: "second" } }],
	...[
		{ arm: "pilot" },
		{ item_key: "other" },
		{ trial_index: 1 },
		{
			attempts: [
				{ ...attempt, attempt_index: 3 },
				attempt,
				{ ...attempt, attempt_index: -1 },
			],
		},
		{ attempts: [{ ...attempt, attempt_index: 3 }] },
		{ attempts: [{ ...attempt, arm: "other" }] },
		{ attempts: [{ ...attempt, trial_index: 1 }] },
		{ attempts: [{ ...attempt, item_key: "other" }] },
	].map(
		(patch) =>
			[
				JSON.stringify(patch),
				{ evidence: { ...evidence, trial: { ...trial, ...patch } } },
			] as const,
	),
] as const)("rejects mismatched comparison %s", async (_, patch) => {
	respond({ ...result, ...patch });
	await expect(compareExternalRuns(project, request, signal)).rejects.toThrow(
		"Unexpected comparison",
	);
});
it("checks an explicit earlier attempt without discarding the latest", async () => {
	respond(result);
	await expect(compareExternalRuns(project, request, signal)).resolves.toEqual(
		result,
	);
});
it("checks the admitting filter, not equality of all categories", async () => {
	const query = {
		...selection,
		view: "trials",
		item_key: "address",
		category: "orders",
		limit: 6,
	} as const;
	const member = {
		category: "dispatch",
		cell: { value: false, outcome: "measured", attempt_index: 0 },
	};
	const row = {
		item_key: "address",
		trial_index: 0,
		category: null,
		baseline: { ...member, category: "orders" },
		candidates: [member, member],
	};
	const page = { ...result, evidence: null, view: "trials", rows: [row] };
	respond(page);
	await expect(compareExternalRuns(project, query, signal)).resolves.toEqual(
		page,
	);
	for (const patch of [
		{ item_key: "unknown" },
		{ baseline: member },
		{ candidates: [member] },
		{ trial_index: null },
		{ trial_index: -1 },
		{ trial_index: 10000 },
		{
			baseline: {
				...member,
				category: "orders",
				cell: { ...member.cell, attempt_index: 8 },
			},
		},
	]) {
		respond({ ...page, rows: [{ ...row, ...patch }] });
		await expect(compareExternalRuns(project, query, signal)).rejects.toThrow(
			"Unexpected comparison",
		);
	}
});
it.each([
	[{ type: "number", name: "test" }],
	[{ type: "boolean", name: "" }],
	[{ name: "bad name", type: "boolean" }],
	[{ name: "x", type: "numeric", unit: 3 }],
	[{ name: "x", type: "numeric", allowed_values: [false] }],
	[{ name: "x", type: "numeric", allowed_values: [] }],
	[{ name: "x", type: "numeric", allowed_values: [1, 1] }],
	[{ name: "x", type: "categorical", allowed_values: ["a", "a"] }],
])("rejects malformed metric %j", async (definition) => {
	respond({
		id: "run",
		project_id: project,
		state: "sealed_complete",
		source: "client_reported",
		manifest: { definitions: [definition] },
	});
	await expect(getBaselineMetrics(project, "run", signal)).rejects.toThrow(
		"Invalid baseline",
	);
});
it.each([0, 1, 16, 17])(
	"accepts only bounded baseline definitions (%i)",
	async (count) => {
		const definitions = Array.from({ length: count }, (_, i) => ({
			type: "boolean",
			name: `test-${i}`,
		}));
		respond({
			id: "run",
			project_id: project,
			state: "sealed_complete",
			source: "client_reported",
			manifest: { definitions },
		});
		const read = getBaselineMetrics(project, "run", signal);
		if (count === 1 || count === 16)
			await expect(read).resolves.toEqual(definitions);
		else await expect(read).rejects.toThrow();
	},
);
