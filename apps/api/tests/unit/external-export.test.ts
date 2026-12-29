import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
	type ExportEnd,
	type ExportHeader,
	type ExportPlan,
	type ExportSource,
	type ExportTrial,
	openExternalExport,
	projectExternalExportPage,
} from "../../src/lib/external-export.js";

const scope = {
	organization_id: "00000000-0000-4000-8000-00000000000a",
	project_id: "00000000-0000-4000-8000-00000000000b",
	run_id: "00000000-0000-4000-8000-00000000000c",
};
const created_at = "2026-01-01T00:00:00.000Z";
const sealed_at = "2026-01-02T00:00:00.001Z";
const pins = {
	version: "external.v1",
	runner: "fixture",
	scorer: "judge",
	host: "rig",
	model: "sample",
	options: "default",
	corpus: "examples",
	revision: "r2",
	protocol: "cold",
	arms: [
		{ arm: "control", build: "b1" },
		{ arm: "absent", build: "b2" },
	],
} as const;

type History = "latest" | "all";
type Fixture = {
	header: ExportHeader;
	end: ExportEnd;
	plan: ExportPlan[];
	trials: ExportTrial[];
};

function legacy(history: History = "all"): Fixture {
	return {
		header: {
			...scope,
			history,
			format: "external-export.v1",
			projection: "comparison.v1",
			created_at,
			sealed_at,
			state: "sealed_partial",
			source: "client_reported",
			predecessor_id: null,
			definition_count: 3,
			item_count: 2,
			planned: 6,
			manifest: {
				...structuredClone(pins),
				arms: pins.arms.map((a) => ({ ...a })),
				items: [
					{ item_key: "z", category: "basic" },
					{ item_key: "A", category: "unplanned" },
				],
				definitions: [
					{ name: "pass", type: "boolean" },
					{ name: "class", type: "categorical", allowed_values: ["yes", "no"] },
					{ name: "Cost", type: "numeric", allowed_values: [1.5, -0] },
				],
			},
		},
		end: {
			...scope,
			history,
			definition_count: 3,
			item_count: 2,
			trial_count: 6,
			observed_count: 5,
			missing_count: 1,
			attempt_count: history === "all" ? 6 : 5,
			record_count: 13,
		},
		plan: [7, 0, 1, 2, null, 3].map((index, i) => ({
			position: i + 1,
			arm: "control",
			item_key: "z",
			trial_index: 9999 - i,
			category: "basic",
			missing: index === null,
			latest_attempt_index: index,
			accepted_count: index === null ? 0 : i === 0 ? 2 : 1,
		})),
		trials: [
			{
				position: 1,
				attempts: [
					{ attempt_index: 7, outcome: "failed", scores: [] },
					...(history === "latest"
						? []
						: [
								{
									attempt_index: 2,
									outcome: "measured" as const,
									scores: [
										{ name: "pass", type: "boolean" as const, value: true },
									],
								},
							]),
				],
			},
			{
				position: 2,
				attempts: [
					{
						attempt_index: 0,
						outcome: "measured",
						scores: [
							{ name: "pass", type: "boolean", value: false },
							{ name: "Cost", type: "numeric", value: -0 },
						],
					},
				],
			},
			{
				position: 3,
				attempts: [{ attempt_index: 1, outcome: "unavailable", scores: [] }],
			},
			{
				position: 4,
				attempts: [{ attempt_index: 2, outcome: "excluded", scores: [] }],
			},
			{ position: 5, attempts: [] },
			{
				position: 6,
				attempts: [
					{
						attempt_index: 3,
						outcome: "measured",
						scores: [{ name: "class", type: "categorical", value: "no" }],
					},
				],
			},
		],
	};
}

function source(f: Fixture): ExportSource {
	return {
		header: f.header,
		end: f.end,
		readPlan: (q) => ({
			...q,
			rows: f.plan.slice(q.offset, q.offset + q.limit),
		}),
		readTrials: (q) => ({
			...q,
			rows: f.trials.slice(q.offset, q.offset + q.limit),
		}),
	};
}

const request = { ...scope, history: "all" as const };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const scopeRef = hash(
	`["external-scope.v1","${scope.organization_id}","${scope.project_id}"]`,
);
function revision(
	history: History,
	state = "sealed_partial",
	run = scope.run_id,
) {
	return hash(
		`["external-revision.v1","${scopeRef}","${run}","${sealed_at}","${state}","external.v1","r2","external-export.v1","comparison.v1","${history}"]`,
	);
}

function prefix(kind: string, history: History, offset: number) {
	return `{"kind":"${kind}","format":"external-export.v1","projection":"comparison.v1","history":"${history}","export_id":"${revision(history)}","offset":${offset},`;
}

function expectedHeader(history: History) {
	return `${prefix("export_manifest", history, 0)}"scope_ref":"${scopeRef}","run_id":"${scope.run_id}","source":"client_reported","predecessor_id":null,"created_at":"2026-01-01T00:00:00.000Z","sealed_at":"2026-01-02T00:00:00.001Z","state":"sealed_partial","definition_count":3,"item_count":2,"planned":6,"manifest":{"version":"external.v1","runner":"fixture","scorer":"judge","host":"rig","model":"sample","options":"default","corpus":"examples","revision":"r2","protocol":"cold","arms":[{"arm":"control","build":"b1"},{"arm":"absent","build":"b2"}]}}\n`;
}

test("manifest is an exact scoped UTF-8 record with declared but unplanned arm, without invented policy", () => {
	const writer = openExternalExport(request, source(legacy()));
	const page = writer.page({ cursor: null, limit: 1 });
	expect(page.bytes).toEqual(Buffer.from(expectedHeader("all")));
});

test("withhold sealed_complete manifest when the independent receipt reports a planned missing cell", () => {
	const f = legacy();
	f.header.state = "sealed_complete";
	expect(() => openExternalExport(request, source(f))).toThrow(
		"COUNT_MISMATCH",
	);
});

test("withhold a partial manifest when a sparse retry is missing from the all-history count", () => {
	const f = legacy();
	f.end.attempt_count = 5;
	expect(() => openExternalExport(request, source(f))).toThrow(
		"COUNT_MISMATCH",
	);
});

test("the same opaque run in another trusted Project cannot produce the first byte", () => {
	const f = legacy();
	f.header.project_id = scope.organization_id;
	expect(() => openExternalExport(request, source(f))).toThrow(
		"WRONG_REVISION",
	);
});

type Writer = ReturnType<typeof openExternalExport>;
function collect(writer: Writer, sizes = [20], start: string | null = null) {
	const pages: Buffer[] = [];
	const seen = new Set<string>();
	if (start !== null) seen.add(start);
	let cursor = start;
	do {
		const options = { cursor, limit: sizes[pages.length % sizes.length]! };
		const page = writer.page(options);
		expect(writer.page(options)).toEqual(page);
		expect(page.bytes.length).toBeGreaterThan(0);
		expect(page.bytes.length).toBeLessThanOrEqual(262_144);
		expect(page.bytes.at(-1)).toBe(10);
		pages.push(page.bytes);
		cursor = page.next_cursor;
		if (cursor !== null) {
			expect(cursor).toMatch(/^[A-Za-z0-9_-]{1,320}$/);
			expect(seen.has(cursor)).toBe(false);
			seen.add(cursor);
		}
	} while (cursor !== null);
	return Buffer.concat(pages);
}

function expectedLegacy(history: History) {
	const prior =
		history === "all"
			? ',{"attempt_index":2,"outcome":"measured","scores":[{"name":"pass","type":"boolean","value":true}]}'
			: "";
	const records = [
		expectedHeader(history),
		`${prefix("metric_definition", history, 0)}"name":"Cost","type":"numeric","allowed_values":[1.5,0]}\n`,
		`${prefix("metric_definition", history, 1)}"name":"class","type":"categorical","allowed_values":["yes","no"]}\n`,
		`${prefix("metric_definition", history, 2)}"name":"pass","type":"boolean"}\n`,
		`${prefix("item", history, 0)}"item_key":"z","category":"basic"}\n`,
		`${prefix("item", history, 1)}"item_key":"A","category":"unplanned"}\n`,
		`${prefix("trial", history, 0)}"position":1,"arm":"control","item_key":"z","trial_index":9999,"category":"basic","missing":false,"latest_attempt_index":7,"attempts":[{"attempt_index":7,"outcome":"failed","scores":[]}${prior}]}\n`,
		`${prefix("trial", history, 1)}"position":2,"arm":"control","item_key":"z","trial_index":9998,"category":"basic","missing":false,"latest_attempt_index":0,"attempts":[{"attempt_index":0,"outcome":"measured","scores":[{"name":"Cost","type":"numeric","value":0},{"name":"pass","type":"boolean","value":false}]}]}\n`,
		`${prefix("trial", history, 2)}"position":3,"arm":"control","item_key":"z","trial_index":9997,"category":"basic","missing":false,"latest_attempt_index":1,"attempts":[{"attempt_index":1,"outcome":"unavailable","scores":[]}]}\n`,
		`${prefix("trial", history, 3)}"position":4,"arm":"control","item_key":"z","trial_index":9996,"category":"basic","missing":false,"latest_attempt_index":2,"attempts":[{"attempt_index":2,"outcome":"excluded","scores":[]}]}\n`,
		`${prefix("trial", history, 4)}"position":5,"arm":"control","item_key":"z","trial_index":9995,"category":"basic","missing":true,"latest_attempt_index":null,"attempts":[]}\n`,
		`${prefix("trial", history, 5)}"position":6,"arm":"control","item_key":"z","trial_index":9994,"category":"basic","missing":false,"latest_attempt_index":3,"attempts":[{"attempt_index":3,"outcome":"measured","scores":[{"name":"class","type":"categorical","value":"no"}]}]}\n`,
		`${prefix("export_end", history, 0)}"definition_count":3,"item_count":2,"trial_count":6,"observed_count":5,"missing_count":1,"attempt_count":${history === "all" ? 6 : 5},"record_count":13}\n`,
	];
	return Buffer.from(records.join(""), "utf8");
}

function golden(name: string, actual: Buffer, expected: Buffer) {
	expect(actual.equals(expected)).toBe(true);
	if (process.env.PR5_SYNTHETIC_RECEIPTS === "1") {
		const dir = `${import.meta.dir}/../../../../.cache/pr5-writer/fixtures`;
		writeFileSync(`${dir}/${name}.jsonl`, actual, { mode: 0o600 });
		writeFileSync(`${dir}/${name}.expected`, expected, { mode: 0o600 });
	}
}

for (const history of ["latest", "all"] as const) {
	test(`${history}: sparse 7 failed after 2 measured, false, -0, omission, excluded, unavailable, planned missing and unplanned declaration`, () => {
		const f = legacy(history);
		const copy = structuredClone(f);
		const writer = openExternalExport({ ...scope, history }, source(f));
		const expected = expectedLegacy(history);
		for (const limits of [[1], [7], [20], [1, 20, 7]]) {
			expect(collect(writer, limits).equals(expected)).toBe(true);
		}
		golden(`legacy-${history}`, collect(writer), expected);
		expect(f).toEqual(copy);
	});
}

function trialStart(writer: Writer) {
	let cursor: string | null = null;
	for (const phase of ["export_manifest", "metric_definition", "item"]) {
		const page = writer.page({ cursor, limit: 20 });
		expect(JSON.parse(page.bytes.toString().split("\n")[0]!).kind).toBe(phase);
		cursor = page.next_cursor;
	}
	if (!cursor) throw Error("missing trial continuation");
	return cursor;
}

test("cold midpoint resume and identical retry with changed page sizes, no repeated or terminal continuation", () => {
	const first = openExternalExport(request, source(legacy()));
	const options = { cursor: trialStart(first), limit: 3 };
	const middle = first.page(options);
	const reopened = openExternalExport(
		{ ...request, export_id: first.export_id },
		source(legacy()),
	);
	expect(reopened.page(options)).toEqual(middle);
	const suffix = collect(reopened, [1, 7, 20], middle.next_cursor);
	expect(Buffer.concat([middle.bytes, suffix])).toEqual(
		collect(first, [20], options.cursor),
	);
	expect(
		reopened.page({ cursor: middle.next_cursor, limit: 7 }).next_cursor,
	).toBeNull();
});

test("exact bytes include LF; a single byte over returns the complete prefix, unsplittable line fails", () => {
	const w = openExternalExport(request, source(legacy()));
	const cursor = trialStart(w);
	const one = w.page({ cursor, limit: 1 });
	const two = w.page({ cursor, limit: 2 });
	expect(w.page({ cursor, limit: 20, byteLimit: two.bytes.length })).toEqual(
		two,
	);
	expect(
		w.page({ cursor, limit: 20, byteLimit: two.bytes.length - 1 }),
	).toEqual(one);
	expect(() =>
		w.page({ cursor, limit: 20, byteLimit: one.bytes.length - 1 }),
	).toThrow("RECORD_TOO_LARGE");
	expect(Buffer.concat([one.bytes, collect(w, [7], one.next_cursor)])).toEqual(
		collect(w, [1], cursor),
	);
	const first = Buffer.byteLength(expectedHeader("all"));
	expect(
		w.page({ cursor: null, limit: 1, byteLimit: first }).bytes.length,
	).toBe(first);
	expect(() =>
		w.page({ cursor: null, limit: 1, byteLimit: first - 1 }),
	).toThrow("RECORD_TOO_LARGE");
});

test("rejects a malformed fetched trial after the first withheld trial", () => {
	const fixture = legacy();
	fixture.trials[2] = { position: 3, attempts: [] };
	const writer = openExternalExport(request, source(fixture));
	const cursor = trialStart(writer);
	const first = writer.page({ cursor, limit: 1 });
	expect(first.next_cursor).not.toBeNull();
	expect(
		writer.page({ cursor, limit: 2, byteLimit: first.bytes.length }),
	).toEqual(first);
	expect(() =>
		writer.page({ cursor, limit: 3, byteLimit: first.bytes.length }),
	).toThrow("INVALID_ATTEMPT");
});

test("canonical continuation rejects mixed history, project, organization, run, revision, phase, offset, trailing bytes and alternate encodings", () => {
	const w = openExternalExport(request, source(legacy()));
	const cursor = trialStart(w);
	for (const changes of [
		{ organization_id: scope.run_id },
		{ project_id: scope.run_id },
		{ run_id: scope.project_id },
		{ sealed_at: "2026-01-03T00:00:00.000Z" },
		{ revision: "r3" },
		{ history: "latest" as const },
	]) {
		const f = legacy(changes.history ?? "all");
		if (changes.revision) f.header.manifest.revision = changes.revision;
		Object.assign(f.header, changes);
		Object.assign(f.end, changes);
		const other = openExternalExport({ ...request, ...changes }, source(f));
		expect(() => other.page({ cursor, limit: 1 })).toThrow("WRONG_REVISION");
		expect(() =>
			openExternalExport(
				{ ...request, export_id: other.export_id },
				source(legacy()),
			),
		).toThrow("WRONG_REVISION");
	}
	const decoded = Buffer.from(cursor, "base64url").toString();
	for (const bad of [
		"",
		cursor + "=",
		cursor + "!",
		"x".repeat(321),
		...[
			decoded + " ",
			decoded + "\n{}",
			decoded.replace("trial", "item"),
			decoded.replace("trial", "export_end"),
			decoded.replace(",0,", ",1,"),
			decoded.replace(",0,", ",-1,"),
			decoded.replace(",0,", ",6,"),
			decoded.replace(",0,", ",0.0,"),
		].map((s) => Buffer.from(s).toString("base64url")),
	]) {
		expect(() => w.page({ cursor: bad, limit: 1 })).toThrow("PHASE_ORDER");
	}
});

test("reject nonpositive, fractional, nonfinite and excessive page limits and byte budgets", () => {
	const w = openExternalExport(request, source(legacy()));
	for (const value of [0, -1, 1.5, NaN, Infinity, 21])
		expect(() => w.page({ cursor: null, limit: value })).toThrow(
			"INVALID_LIMIT",
		);
	for (const value of [0, -1, 1.5, NaN, Infinity, 262145])
		expect(() => w.page({ cursor: null, limit: 1, byteLimit: value })).toThrow(
			"INVALID_LIMIT",
		);
});

const completeRun = "00000000-0000-4000-8000-00000000000d";
const partialRun = "00000000-0000-4000-8000-00000000000e";

// Synthetic inputs to the paired regression in external-results.test.ts:1496–1606.
function paired(partial = false, history: History = "all"): Fixture {
	const { header, end } = legacy(history);
	const run_id = partial ? partialRun : completeRun;
	const items = Array.from({ length: 8 }, (_, i) => ({
		item_key: `case-${i}`,
		category: i < 4 ? "basic" : "hard",
	}));
	const arms = [
		{ arm: "control", build: "b1" },
		{ arm: "variant", build: "b2" },
	];
	header.manifest = {
		...pins,
		items,
		arms,
		definitions: [
			{ name: "latency", type: "numeric", unit: "ms" },
			{ name: "exact", type: "boolean" },
			{ name: "class", type: "categorical", allowed_values: ["a", "b"] },
		],
		comparison: {
			version: "paired.v1",
			suite: "routing",
			scenario: "support",
			runner_revision: "v1",
			scorer_revision: "v2",
			corpus_revision: "v3",
			treatment: "arm_build",
			pairing: "item_trial",
			denominator: "supplied_measured_trials",
			metrics: [
				{
					name: "exact",
					version: "v1",
					role: "quality",
					direction: "higher",
					aggregation: "rate",
				},
				{
					name: "latency",
					version: "v1",
					role: "performance",
					direction: "lower",
					aggregation: "median",
				},
				{
					name: "class",
					version: "v1",
					role: "quality",
					direction: "unordered",
					aggregation: "frequencies",
				},
			],
		},
	};
	const plan: ExportPlan[] = [];
	const trials: ExportTrial[] = [];
	for (const [i, item] of items.entries()) {
		for (const { arm } of arms) {
			const variant = arm === "variant";
			const position = plan.length + 1;
			const missing = partial && variant && i === 3;
			plan.push({
				...item,
				position,
				arm,
				trial_index: 0,
				missing,
				latest_attempt_index: missing ? null : 0,
				accepted_count: missing ? 0 : 1,
			});
			const value = (variant ? [0, 10, 20, 40, 50, 60] : [0, 10, 20, 30, 40])[
				i
			];
			const scores: ExportTrial["attempts"][number]["scores"] = [];
			if (value !== undefined)
				scores.push({ name: "latency", type: "numeric", unit: "ms", value });
			if (i < 6)
				scores.push({
					name: "exact",
					type: "boolean",
					value: i < (variant ? 4 : 3),
				});
			trials.push({
				position,
				attempts: missing
					? []
					: [
							{
								attempt_index: 0,
								outcome: i < 6 ? "measured" : "excluded",
								scores,
							},
						],
			});
		}
	}
	return {
		header: {
			...header,
			run_id,
			state: partial ? "sealed_partial" : "sealed_complete",
			planned: 16,
			item_count: 8,
		},
		end: {
			...end,
			run_id,
			trial_count: 16,
			item_count: 8,
			observed_count: partial ? 15 : 16,
			missing_count: partial ? 1 : 0,
			attempt_count: partial ? 15 : 16,
			record_count: 29,
		},
		plan,
		trials,
	};
}

function expectedPaired(partial: boolean, history: History) {
	const run_id = partial ? partialRun : completeRun;
	const state = partial ? "sealed_partial" : "sealed_complete";
	const common = {
		format: "external-export.v1",
		projection: "comparison.v1",
		history,
		export_id: revision(history, state, run_id),
	};
	const fields = (kind: string, offset: number) => ({
		kind,
		...common,
		offset,
	});
	const records: object[] = [
		{
			...fields("export_manifest", 0),
			scope_ref: scopeRef,
			run_id,
			source: "client_reported",
			predecessor_id: null,
			created_at,
			sealed_at,
			state,
			definition_count: 3,
			item_count: 8,
			planned: 16,
			manifest: {
				version: "external.v1",
				runner: "fixture",
				scorer: "judge",
				host: "rig",
				model: "sample",
				options: "default",
				corpus: "examples",
				revision: "r2",
				protocol: "cold",
				arms: [
					{ arm: "control", build: "b1" },
					{ arm: "variant", build: "b2" },
				],
				comparison: {
					version: "paired.v1",
					suite: "routing",
					scenario: "support",
					runner_revision: "v1",
					scorer_revision: "v2",
					corpus_revision: "v3",
					treatment: "arm_build",
					pairing: "item_trial",
					denominator: "supplied_measured_trials",
					metrics: [
						{
							name: "class",
							version: "v1",
							role: "quality",
							direction: "unordered",
							aggregation: "frequencies",
						},
						{
							name: "exact",
							version: "v1",
							role: "quality",
							direction: "higher",
							aggregation: "rate",
						},
						{
							name: "latency",
							version: "v1",
							role: "performance",
							direction: "lower",
							aggregation: "median",
						},
					],
				},
			},
		},
		{
			...fields("metric_definition", 0),
			name: "class",
			type: "categorical",
			allowed_values: ["a", "b"],
		},
		{ ...fields("metric_definition", 1), name: "exact", type: "boolean" },
		{
			...fields("metric_definition", 2),
			name: "latency",
			type: "numeric",
			unit: "ms",
		},
	];
	const items = [
		"basic",
		"basic",
		"basic",
		"basic",
		"hard",
		"hard",
		"hard",
		"hard",
	].map((category, i) => ({ item_key: `case-${i}`, category }));
	for (const [i, item] of items.entries())
		records.push({ ...fields("item", i), ...item });
	const expected: [boolean?, number?][] = [
		[true, 0],
		[true, 0],
		[true, 10],
		[true, 10],
		[true, 20],
		[true, 20],
		[false, 30],
		[true, 40],
		[false, 40],
		[false, 50],
		[false],
		[false, 60],
		[],
		[],
		[],
		[],
	];
	for (const [i, [exact, ms]] of expected.entries()) {
		const { item_key, category } = items[Math.floor(i / 2)]!;
		const missing = partial && i === 7;
		const scores: object[] = [];
		if (exact !== undefined)
			scores.push({ name: "exact", type: "boolean", value: exact });
		if (ms !== undefined)
			scores.push({ name: "latency", type: "numeric", value: ms, unit: "ms" });
		records.push({
			...fields("trial", i),
			position: i + 1,
			arm: i % 2 ? "variant" : "control",
			item_key,
			trial_index: 0,
			category,
			missing,
			latest_attempt_index: missing ? null : 0,
			attempts: missing
				? []
				: [
						{
							attempt_index: 0,
							outcome: i >= 12 ? "excluded" : "measured",
							scores,
						},
					],
		});
	}
	records.push({
		...fields("export_end", 0),
		definition_count: 3,
		item_count: 8,
		trial_count: 16,
		observed_count: partial ? 15 : 16,
		missing_count: partial ? 1 : 0,
		attempt_count: partial ? 15 : 16,
		record_count: 29,
	});
	return Buffer.from(records.map((r) => JSON.stringify(r) + "\n").join(""));
}

for (const partial of [false, true]) {
	for (const history of ["latest", "all"] as const) {
		const name = `paired-${partial ? "partial" : "complete"}-${history}`;
		test(`${name}: exact paired.v1 pins, measured inputs, omission, matching exclusions and fourth variant success boundary`, () => {
			const f = paired(partial, history);
			const writer = openExternalExport(
				{ ...scope, run_id: f.header.run_id, history },
				source(f),
			);
			const expected = expectedPaired(partial, history);
			for (const sizes of [[1], [7], [20], [7, 1, 20]])
				expect(collect(writer, sizes).equals(expected)).toBe(true);
			golden(name, collect(writer), expected);
		});
	}
}

test("single-page async reads preserve pure legacy and paired bytes and continuations", async () => {
	for (const history of ["latest", "all"] as const) {
		for (const f of [
			legacy(history),
			paired(false, history),
			paired(true, history),
		]) {
			const expected = { ...scope, run_id: f.header.run_id, history };
			const writer = openExternalExport(expected, source(f));
			let cursor: string | null = null;
			do {
				const options = { cursor, limit: 5 };
				const page = writer.page(options);
				const actual = await projectExternalExportPage(
					expected,
					options,
					async () => ({
						header: f.header,
						end: f.end,
						plan: f.plan,
						readTrials: async (offset, limit) =>
							f.trials.slice(offset, offset + limit),
					}),
				);
				expect(actual).toEqual(page);
				cursor = page.next_cursor;
			} while (cursor !== null);
		}
	}
});

function refuses(action: () => unknown, code: string) {
	let failure: unknown;
	try {
		action();
	} catch (e) {
		failure = e;
	}
	expect(failure).toBeInstanceOf(Error);
	if (failure instanceof Error) {
		expect(failure.message).toBe(code);
		expect(failure.stack).toBe(code);
		expect(failure.cause).toBeUndefined();
		expect(Object.keys(failure)).toEqual([]);
	}
}

function invalid(f: Fixture, code: string) {
	const expected = {
		...request,
		run_id: f.header.run_id,
		history: f.header.history,
	};
	refuses(() => collect(openExternalExport(expected, source(f))), code);
}

test("both independently sourced receipts, even for a complete run, must reconcile with declarations, planned cells, retries and seal", () => {
	for (const key of [
		"definition_count",
		"item_count",
		"trial_count",
		"observed_count",
		"missing_count",
		"attempt_count",
		"record_count",
	] as const) {
		const f = paired();
		f.end[key]++;
		invalid(f, "COUNT_MISMATCH");
	}
	for (const change of [
		{ item_count: 1 },
		{ definition_count: 2 },
		{ planned: 0 },
		{ planned: 10001 },
		{ planned: 6.1 },
	]) {
		const f = legacy();
		Object.assign(f.header, change);
		invalid(f, "COUNT_MISMATCH");
	}
	const f = paired();
	f.header.state = "sealed_partial";
	invalid(f, "COUNT_MISMATCH");
	const latest = legacy("latest");
	latest.end.attempt_count = 6;
	invalid(latest, "COUNT_MISMATCH");
	const none = legacy();
	for (const p of none.plan)
		Object.assign(p, {
			missing: true,
			latest_attempt_index: null,
			accepted_count: 0,
		});
	for (const t of none.trials) t.attempts = [];
	Object.assign(none.end, {
		observed_count: 0,
		missing_count: 6,
		attempt_count: 0,
	});
	expect(
		collect(openExternalExport(request, source(none))).toString(),
	).toContain('"observed_count":0,"missing_count":6,"attempt_count":0');
});

test("reject unsupported bindings, uploading state, invalid source, UUIDs, dates, chronology and missing required pins", () => {
	for (const change of [
		{ format: "external-export.v2" },
		{ projection: "comparison.v2" },
		{ history: "best" },
		{ organization_id: "x" },
		{ predecessor_id: undefined },
	]) {
		const f = legacy();
		Object.assign(f.header, change);
		invalid(f, "WRONG_REVISION");
	}
	for (const change of [
		{ state: "uploading" },
		{ state: "sealed" },
		{ sealed_at: null },
		{ source: "managed" },
		{ predecessor_id: scope.run_id },
		{ sealed_at: "2026-02-30T00:00:00.000Z" },
		{ created_at: "2026-01-01T00:00:00Z" },
		{ created_at: "2026-01-03T00:00:00.000Z" },
	]) {
		const f = legacy();
		Object.assign(f.header, change);
		invalid(f, "INVALID_MANIFEST");
	}
	for (const change of [
		{ version: "external.v2" },
		{ runner: undefined },
		{ scorer: "" },
		{ protocol: "no space" },
		{ host: "héllo" },
		{ options: "a".repeat(49) },
		{ model: "0".repeat(32) },
		{ corpus: "xApiKey" },
		{ arms: [] },
		{ items: [] },
		{ definitions: [] },
		{ comparison: null },
	]) {
		const f = legacy();
		Object.assign(f.header.manifest, change);
		invalid(f, "INVALID_MANIFEST");
	}
	const f = legacy();
	f.header.predecessor_id = partialRun.toUpperCase();
	f.header.run_id = scope.run_id.toUpperCase();
	const actual = openExternalExport(request, source(f)).page({
		cursor: null,
		limit: 1,
	});
	expect(actual.bytes.toString()).toBe(
		expectedHeader("all").replace(
			'"predecessor_id":null',
			`"predecessor_id":"${partialRun}"`,
		),
	);
});

test("real manifest refinements reject duplicate declarations and invalid units, domains and policies", () => {
	for (const change of [
		(m: ExportHeader["manifest"]) => m.arms.push(m.arms[0]!),
		(m: ExportHeader["manifest"]) => m.items.push(m.items[0]!),
		(m: ExportHeader["manifest"]) => m.definitions.push(m.definitions[0]!),
		(m: ExportHeader["manifest"]) => m.comparison!.metrics.pop(),
		(m: ExportHeader["manifest"]) =>
			m.comparison!.metrics.push(m.comparison!.metrics[0]!),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!, { pairing: "position" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!, { denominator: "planned" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!.metrics[2]!, { direction: "higher" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!.metrics[0]!, { name: "unknown" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!.metrics[0]!, { aggregation: "median" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!.metrics[1]!, { role: "speed" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.comparison!.metrics[1]!, { direction: "unordered" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.definitions[0]!, { unit: undefined }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.definitions[1]!, { unit: "ms" }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.definitions[2]!, { allowed_values: ["a", "a"] }),
		(m: ExportHeader["manifest"]) =>
			Object.assign(m.definitions[2]!, { allowed_values: undefined }),
	]) {
		const f = paired();
		change(f.header.manifest);
		invalid(f, "INVALID_MANIFEST");
	}
	for (const allowed_values of [
		[],
		[0, -0],
		["1"],
		[Infinity],
		[Number.MAX_SAFE_INTEGER + 1],
		Array.from({ length: 33 }, (_, i) => i),
	]) {
		const f = legacy();
		Object.assign(f.header.manifest.definitions[2]!, { allowed_values });
		invalid(f, "INVALID_MANIFEST");
	}
});

test("reject reordered positions, duplicates, unknown declarations, category disagreement, implicit missing and impossible sparse selections", () => {
	for (const change of [
		{ position: 0 },
		{ position: 2 },
		{ trial_index: 9998 },
		{ trial_index: 10000 },
		{ trial_index: 0.1 },
		{ arm: "other" },
		{ item_key: "other" },
		{ category: "wrong" },
		{ category: undefined },
		{ missing: undefined },
		{ missing: true },
		{ latest_attempt_index: null },
		{ latest_attempt_index: 8 },
		{ latest_attempt_index: 0 },
		{ accepted_count: 0 },
		{ accepted_count: 9 },
	]) {
		const f = legacy();
		Object.assign(f.plan[0]!, change);
		invalid(f, "INVALID_PLAN");
	}
	for (const change of [
		{ missing: false },
		{ latest_attempt_index: 0 },
		{ accepted_count: 1 },
	]) {
		const f = legacy();
		Object.assign(f.plan[4]!, change);
		invalid(f, "INVALID_PLAN");
	}
	const f = legacy();
	f.trials.reverse();
	invalid(f, "INVALID_PLAN");
});

test("reject missing, extra or misordered attempts, chosen success, ineligible scores, omitted arrays, duplicate names and unsafe or out-of-domain values", () => {
	for (const change of [
		{ attempt_index: 2 },
		{ attempt_index: 8 },
		{ attempt_index: -1 },
		{ outcome: "success" },
		{ outcome: "measured" },
		{ scores: null },
		{ scores: [{ name: "pass", type: "boolean", value: true }] },
	]) {
		const f = legacy();
		Object.assign(f.trials[0]!.attempts[0]!, change);
		invalid(f, "INVALID_ATTEMPT");
	}
	for (const change of [
		(f: Fixture) => f.trials[0]!.attempts.reverse(),
		(f: Fixture) => f.trials[0]!.attempts.pop(),
		(f: Fixture) => f.trials[1]!.attempts.pop(),
		(f: Fixture) => f.trials[4]!.attempts.push(f.trials[1]!.attempts[0]!),
		(f: Fixture) =>
			Object.assign(f.trials[0]!.attempts[1]!, { attempt_index: 7 }),
		(f: Fixture) => Object.assign(f.trials[0]!.attempts[1]!, { scores: [] }),
		(f: Fixture) =>
			Object.assign(f.trials[5]!.attempts[0]!.scores[0]!, { value: "maybe" }),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!.scores[0]!, { value: 0 }),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!.scores[0]!, { unit: "ms" }),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!.scores[1]!, { unit: "ms" }),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!.scores[1]!, { name: "pass" }),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!.scores[1]!, { name: "other" }),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!.scores[1]!, {
				type: "boolean",
				value: false,
			}),
		(f: Fixture) =>
			f.trials[1]!.attempts[0]!.scores.push({
				name: "pass",
				type: "boolean",
				value: true,
			}),
		(f: Fixture) =>
			Object.assign(f.trials[1]!.attempts[0]!, {
				scores: Array(17).fill({ name: "pass", type: "boolean", value: true }),
			}),
	]) {
		const f = legacy();
		change(f);
		invalid(f, "INVALID_ATTEMPT");
	}
	for (const change of [
		{ unit: "s" },
		{ unit: undefined },
		...[false, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "0"].map(
			(value) => ({ value }),
		),
	]) {
		const f = paired();
		Object.assign(f.trials[0]!.attempts[0]!.scores[0]!, change);
		invalid(f, "INVALID_ATTEMPT");
	}
	const f = legacy();
	Object.assign(f.trials[1]!.attempts[0]!.scores[1]!, { value: 1 });
	invalid(f, "INVALID_ATTEMPT");
	const latest = legacy("latest");
	latest.trials[0]!.attempts = legacy().trials[0]!.attempts;
	invalid(latest, "INVALID_ATTEMPT");
});

test("latest cannot substitute the earlier successful attempt, even when the count still matches", () => {
	const f = legacy("latest");
	f.trials[0]!.attempts = [legacy().trials[0]!.attempts[1]!];
	invalid(f, "INVALID_ATTEMPT");
});

test("provisional numeric emission uses finite JS JSON tokens with safe integral values", () => {
	const f = paired();
	for (const [i, value] of [
		1e-7,
		1.25,
		-0,
		Number.MAX_SAFE_INTEGER,
	].entries()) {
		f.trials[i]!.attempts[0]!.scores[0]!.value = value;
	}
	const bytes = collect(
		openExternalExport({ ...request, run_id: completeRun }, source(f)),
	);
	const tokens = [...bytes.toString().matchAll(/"value":([^,]+),"unit":"ms"/g)];
	expect(tokens.slice(0, 4).map((match) => match[1])).toEqual([
		"1e-7",
		"1.25",
		"0",
		"9007199254740991",
	]);
});

test("a duplicate across plan windows fails before projection; incomplete last window cannot release the trailer", () => {
	const f = legacy();
	f.header.planned = 21;
	Object.assign(f.end, {
		trial_count: 21,
		record_count: 28,
		observed_count: 20,
		attempt_count: 21,
	});
	for (let i = 6; i < 21; i++)
		f.plan.push({
			...f.plan[1]!,
			position: i + 1,
			trial_index: i === 20 ? 9998 : i,
		});
	refuses(() => openExternalExport(request, source(f)), "INVALID_PLAN");
	const broken = legacy();
	broken.trials.pop();
	const w = openExternalExport(request, source(broken));
	const before = w.page({ cursor: trialStart(w), limit: 5 });
	expect(before.bytes.toString()).not.toContain("export_end");
	refuses(
		() => w.page({ cursor: before.next_cursor, limit: 7 }),
		"COUNT_MISMATCH",
	);
	const missing = source(legacy());
	Reflect.deleteProperty(missing, "readTrials");
	refuses(() => openExternalExport(request, missing), "INCOMPLETE_EXPORT");
});

test("fail closed for unbound or truncated source windows in both phases", () => {
	for (const method of ["readPlan", "readTrials"] as const) {
		for (const [change, code] of [
			[{ project_id: scope.run_id }, "WRONG_REVISION"],
			[{ run_id: scope.project_id }, "WRONG_REVISION"],
			[{ organization_id: scope.run_id }, "WRONG_REVISION"],
			[{ export_id: "bad" }, "WRONG_REVISION"],
			[{ history: "latest" }, "WRONG_REVISION"],
			[{ phase: "item" }, "PHASE_ORDER"],
			[{ offset: 2 }, "PHASE_ORDER"],
			[{ limit: 200 }, "PHASE_ORDER"],
			[{ rows: [] }, "COUNT_MISMATCH"],
			[{ rows: Array(21) }, "COUNT_MISMATCH"],
		] as const) {
			const s = source(legacy());
			if (method === "readPlan")
				s.readPlan = (q) => Object.assign({ ...q, rows: [] }, change);
			else s.readTrials = (q) => Object.assign({ ...q, rows: [] }, change);
			refuses(() => collect(openExternalExport(request, s)), code);
		}
	}
	const f = legacy();
	f.end.project_id = scope.run_id;
	invalid(f, "WRONG_REVISION");
});

test("no private envelope, reference, Actor, batch, retry or exception marker on wire or in errors, stacks or causes", () => {
	const marker = "synthetic-secret-marker-pr5";
	const f = legacy();
	for (const target of [
		f.header,
		f.end,
		f.plan[0]!,
		f.trials[0]!,
		f.trials[0]!.attempts[1]!,
	]) {
		Object.assign(target, {
			trace_id: marker,
			observation_id: marker,
			trace: { link: marker },
			reported_by_actor_id: marker,
			batch_id: marker,
			retry_key: marker,
			id: marker,
			received_at: marker,
			metadata: marker,
			toJSON: () => marker,
		});
	}
	expect(
		collect(openExternalExport(request, source(f))).equals(
			expectedLegacy("all"),
		),
	).toBe(true);
	for (const target of [
		f.header.manifest,
		f.header.manifest.items[0]!,
		f.header.manifest.definitions[0]!,
		f.header.manifest.arms[0]!,
	]) {
		Object.assign(target, { [marker]: null });
		invalid(f, "INVALID_MANIFEST");
		Reflect.deleteProperty(target, marker);
	}
	Object.assign(f.trials[0]!.attempts[1]!.scores[0]!, { [marker]: marker });
	invalid(f, "INVALID_ATTEMPT");
	const declaration = paired();
	Object.assign(declaration.header.manifest.comparison!.metrics[0]!, {
		[marker]: marker,
	});
	invalid(declaration, "INVALID_MANIFEST");
	const fail = () => {
		throw new Error(marker, { cause: new Error(marker) });
	};
	refuses(
		() => openExternalExport(request, { ...source(legacy()), readPlan: fail }),
		"INCOMPLETE_EXPORT",
	);
	refuses(
		() =>
			collect(
				openExternalExport(request, { ...source(legacy()), readTrials: fail }),
			),
		"INCOMPLETE_EXPORT",
	);
	refuses(
		() =>
			openExternalExport(request, source(legacy())).page({
				cursor: marker,
				limit: 1,
			}),
		"PHASE_ORDER",
	);
});

test("no SQL, route, live adapter, logger or reducer import in projection", async () => {
	const parser = new Bun.Transpiler({ loader: "ts" });
	const text = await Bun.file(
		`${import.meta.dir}/../../src/lib/external-export.ts`,
	).text();
	expect(parser.scanImports(text).map((i) => i.path)).toEqual([
		"node:crypto",
		"../schemas/external-evaluation-runs.js",
	]);
	expect(text).not.toMatch(
		/\b(?:SELECT|INSERT|UPDATE|DELETE|fetch|console|process|localeCompare)\b/,
	);
});

function virtual(planned: number, extraDigits = 0) {
	const { header, end } = legacy();
	const definitions = Array.from({ length: 16 }, (_, i) => ({
		name: `M${i}`.padEnd(32, "x"),
		type: "numeric" as const,
		unit: "units-v1",
	}));
	const items = Array.from({ length: planned }, (_, i) => ({
		item_key: `case-${i}`,
		category: "basic",
	}));
	const counters = {
		planReads: 0,
		trialReads: 0,
		maxPlan: 0,
		maxTrials: 0,
		loadedAttempts: 0,
	};
	const s: ExportSource = {
		header: {
			...header,
			planned,
			item_count: planned,
			definition_count: 16,
			state: "sealed_complete",
			manifest: { ...header.manifest, definitions, items },
		},
		end: {
			...end,
			definition_count: 16,
			item_count: planned,
			trial_count: planned,
			observed_count: planned,
			missing_count: 0,
			attempt_count: planned * 8,
			record_count: 18 + 2 * planned,
		},
		readPlan(q) {
			counters.planReads++;
			counters.maxPlan = Math.max(counters.maxPlan, q.limit);
			return {
				...q,
				rows: Array.from({ length: q.limit }, (_, i) => ({
					position: q.offset + i + 1,
					arm: "control",
					...items[q.offset + i]!,
					trial_index: 0,
					missing: false,
					latest_attempt_index: 7,
					accepted_count: 8,
				})),
			};
		},
		readTrials(q) {
			counters.trialReads++;
			counters.maxTrials = Math.max(counters.maxTrials, q.limit);
			counters.loadedAttempts += q.limit * 8;
			return {
				...q,
				rows: Array.from({ length: q.limit }, (_, i) => ({
					position: q.offset + i + 1,
					attempts: Array.from({ length: 8 }, (_, j) => ({
						attempt_index: 7 - j,
						outcome: "measured" as const,
						scores: definitions.map((d, k) => {
							const ordinal = ((q.offset + i) * 8 + j) * 16 + k;
							const digits = Math.min(
								12,
								Math.max(0, extraDigits - 12 * ordinal),
							);
							return { ...d, value: digits ? 10 ** digits : 0 };
						}),
					})),
				})),
			};
		},
	};
	return { writer: openExternalExport(request, s), counters };
}

test("hard 262144-byte boundary includes final LF and trailer; one more byte resumes before the last trial", () => {
	function lastWindow(digits: number) {
		const { writer } = virtual(20, digits);
		const cursor = trialStart(writer);
		return { writer, cursor, ...writer.page({ cursor, limit: 20 }) };
	}
	const room = 262144 - lastWindow(0).bytes.length;
	const exact = lastWindow(room);
	expect(exact.bytes.length).toBe(262144);
	expect(exact.next_cursor).toBeNull();
	const over = lastWindow(room + 1);
	expect(over.bytes.toString().split("\n").length - 1).toBe(19);
	expect(over.next_cursor).not.toBeNull();
	const tail = over.writer.page({ cursor: over.next_cursor, limit: 1 });
	expect(tail.next_cursor).toBeNull();
	expect(over.bytes.length + tail.bytes.length).toBe(262145);
	expect(
		Buffer.concat([over.bytes, tail.bytes]).equals(
			collect(over.writer, [7], over.cursor),
		),
	).toBe(true);
	expect(() =>
		over.writer.page({
			cursor: over.next_cursor,
			limit: 1,
			byteLimit: tail.bytes.length - 1,
		}),
	).toThrow("RECORD_TOO_LARGE");
});

test("virtual maximum: 10000 planned, 80000 attempts, 1280000 scores, no accumulated artifact", () => {
	const startRSS = process.memoryUsage.rss();
	const start = performance.now();
	const { writer, counters } = virtual(10000);
	expect(counters.trialReads).toBe(0);
	const digest = createHash("sha256");
	let cursor: string | null = null;
	let total = 0,
		pages = 0,
		largest = 0,
		records = 0,
		items = 0,
		trials = 0,
		attempts = 0,
		scores = 0,
		ends = 0;
	do {
		const page = writer.page({ cursor, limit: 20 });
		expect(page.bytes.length).toBeLessThanOrEqual(262144);
		largest = Math.max(largest, page.bytes.length);
		total += page.bytes.length;
		pages++;
		digest.update(page.bytes);
		expect(page.bytes.at(-1)).toBe(10);
		for (const text of page.bytes.toString().slice(0, -1).split("\n")) {
			const row = JSON.parse(text);
			records++;
			if (row.kind === "item") expect(row.item_key).toBe(`case-${items++}`);
			if (row.kind === "trial") {
				expect(row.item_key).toBe(`case-${trials}`);
				expect(row.position).toBe(++trials);
				attempts += row.attempts.length;
				for (const attempt of row.attempts) scores += attempt.scores.length;
			}
			if (row.kind === "export_end") {
				ends++;
				expect(page.next_cursor).toBeNull();
				expect(row).toMatchObject({
					trial_count: 10000,
					observed_count: 10000,
					missing_count: 0,
					attempt_count: 80000,
					record_count: 20018,
				});
			}
		}
		expect(pages).toBeLessThanOrEqual(20018);
		cursor = page.next_cursor;
	} while (cursor !== null);
	expect({ records, items, trials, attempts, scores, ends }).toEqual({
		records: 20018,
		items: 10000,
		trials: 10000,
		attempts: 80000,
		scores: 1280000,
		ends: 1,
	});
	expect(counters).toEqual({
		planReads: 500,
		trialReads: 500,
		maxPlan: 20,
		maxTrials: 20,
		loadedAttempts: 80000,
	});
	if (process.env.PR5_SYNTHETIC_RECEIPTS === "1")
		process.stdout.write(
			JSON.stringify({
				startRSSBytes: startRSS,
				endRSSBytes: process.memoryUsage.rss(),
				processMaxRSSKiB: process.resourceUsage().maxRSS,
				elapsedMs: performance.now() - start,
				pages,
				largest,
				total,
				records,
				items,
				trials,
				attempts,
				scores,
				ends,
				...counters,
				sha256: digest.digest("hex"),
			}) + "\n",
		);
}, 60000);
