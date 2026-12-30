import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient, type QueryResult } from "pg";
import { ch, closeClickHouseClient } from "../../src/db/clickhouse";
import { readExternalExportPage } from "../../src/db/external-export";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores";

const organization_id = randomUUID();
const project_id = randomUUID();
const other = randomUUID();
const actor = randomUUID();
const scope = { organization_id, project_id };
const trace = "a".repeat(32);
const span = "b".repeat(16);
let pool: Pool;
let db: PoolClient;

// Use only the migrated private fixture. All rows, including malformed inputs
// not representable through the product API, belong to this rollback.
beforeAll(async () => {
	const config = otlpDisposableDatastores(
		process.env,
		`otlp_extension_${randomUUID().replaceAll("-", "")}`,
	);
	const database = process.env.POSTGRES_DB;
	if (!database || !/^[A-Za-z0-9_-]+$/.test(database))
		throw new Error("A migrated test database is required");
	const url = new URL(config.postgresAdminUrl);
	url.pathname = `/${database}`;
	pool = new Pool({ connectionString: url.toString() });
	db = await pool.connect();
	expect((await db.query("SELECT current_database() AS db")).rows[0].db).toBe(
		database,
	);
	await db.query("BEGIN");
	await db.query(
		`WITH org AS (INSERT INTO organizations(id,name,slug,default_project_id)
		 VALUES ($1,'Export',$1::uuid::text,$2) RETURNING id)
		 INSERT INTO projects(id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM org`,
		[organization_id, other],
	);
	await db.query(
		"INSERT INTO projects(id,organization_id,name,slug) VALUES ($1,$2,'Export','export')",
		[project_id, organization_id],
	);
	await db.query("INSERT INTO actors(id) VALUES ($1)", [actor]);
	await db.query(
		`INSERT INTO actor_identities(actor_id,organization_id,provider_namespace,canonical_subject)
		 VALUES ($1,$2,'basic:v1','export-test')`,
		[actor, organization_id],
	);
});

afterAll(async () => {
	try {
		if (db) await db.query("ROLLBACK");
	} finally {
		db?.release();
		await pool?.end();
		await closeClickHouseClient();
	}
});

const pins = {
	version: "external.v1",
	runner: "runner",
	scorer: "scorer",
	host: "rig",
	model: "model",
	options: "defaults",
	corpus: "sample",
	revision: "r1",
	protocol: "cold",
	arms: [{ arm: "control", build: "b1" }],
};
const items = [
	{ item_key: "z", category: "basic" },
	{ item_key: "A", category: "unplanned" },
];
const definitions = [
	{ name: "pass", type: "boolean" },
	{ name: "cost", type: "numeric", unit: "ms" },
];
const manifest = { ...pins, items, definitions };
const scores = [
	{ name: "pass", type: "boolean", value: false },
	{ name: "cost", type: "numeric", value: 0, unit: "ms" },
];
const created = "2026-01-01T00:00:00.001Z";
const sealed = "2026-01-01T00:00:00.002Z";

type Row = [position: number, index: number, outcome: string, scores?: string];
async function fixture(
	planned: number,
	attempts: Row[],
	mode: "partial" | "complete" | "uploading",
	options: { cells?: number; manifest?: string; predecessor?: string } = {},
) {
	const id = randomUUID();
	const key = [organization_id, project_id, id];
	await db.query(
		`INSERT INTO external_evaluation_runs(organization_id,project_id,id,reported_by_actor_id,
		 retry_key,manifest,planned,created_at,predecessor_id)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		[
			...key,
			actor,
			`retry-${id}`,
			options.manifest ?? JSON.stringify(manifest),
			planned,
			created,
			options.predecessor,
		],
	);
	await db.query(
		`INSERT INTO external_evaluation_cells(organization_id,project_id,run_id,position,arm,item_key,trial_index)
		 SELECT $1,$2,$3,n,'control','z',n-1 FROM generate_series(1,$4::int) n`,
		[...key, options.cells ?? planned],
	);
	for (let start = 0; start < attempts.length; start += 100) {
		const batch = randomUUID();
		await db.query(
			`INSERT INTO external_evaluation_batches(organization_id,project_id,run_id,id,reported_by_actor_id,retry_key)
			 VALUES ($1,$2,$3,$4,$5,$6)`,
			[...key, batch, actor, `batch-${batch}`],
		);
		const rows = attempts
			.slice(start, start + 100)
			.map(([position, index, outcome, data]) => ({
				position,
				index,
				outcome,
				data: data ?? (outcome === "measured" ? JSON.stringify(scores) : "[]"),
			}));
		await db.query(
			`INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,
			 batch_position,attempt_index,outcome,scores,trace_id,observation_id)
			 SELECT $1,$2,$3,(a->>'position')::int,$4,n,(a->>'index')::int,a->>'outcome',(a->>'data')::jsonb,$5,$6
			 FROM jsonb_array_elements($7::jsonb) WITH ORDINALITY AS input(a,n)`,
			[...key, batch, trace, span, JSON.stringify(rows)],
		);
	}
	if (mode !== "uploading")
		await db.query(
			`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode,sealed_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
			[...key, actor, `seal-${id}`, mode, sealed],
		);
	return { ...scope, run_id: id, history: "all" as "all" | "latest" };
}

type Selection = Awaited<ReturnType<typeof fixture>>;
const start = { cursor: null, limit: 20 };
async function trials(selection: Selection) {
	let cursor: string | null = null;
	for (const kind of ["export_manifest", "metric_definition", "item"]) {
		const page = await readExternalExportPage(db, selection, {
			cursor,
			limit: 20,
		});
		expect(JSON.parse(page.bytes.toString().split("\n")[0]!).kind).toBe(kind);
		cursor = page.next_cursor;
	}
	expect(cursor).not.toBeNull();
	return cursor;
}
async function download(selection: Selection, limit: number) {
	const chunks: Buffer[] = [];
	let cursor: string | null = null;
	do {
		const page = await readExternalExportPage(db, selection, { cursor, limit });
		expect(page.bytes.length).toBeLessThanOrEqual(262144);
		expect(page.bytes.at(-1)).toBe(10);
		chunks.push(page.bytes);
		cursor = page.next_cursor;
		expect(chunks.length).toBeLessThan(50);
	} while (cursor);
	return Buffer.concat(chunks).toString();
}

test("sealed export keeps the highest accepted failure, sparse history, missing cells and canonical public fields without telemetry", async () => {
	const all = await fixture(
		3,
		[
			[1, 7, "failed"],
			[1, 2, "measured"],
			[3, 0, "measured"],
		],
		"partial",
	);
	const lookup = spyOn(ch(), "query").mockRejectedValue(new Error("no lookup"));
	try {
		for (const history of ["all", "latest"] as const) {
			const selection = { ...all, history };
			const bytes = await download(selection, 20);
			expect(await download(selection, 1)).toBe(bytes);
			const rows = bytes
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			const { export_id, scope_ref } = rows[0];
			expect(export_id).toMatch(/^[a-f0-9]{64}$/);
			expect(scope_ref).toMatch(/^[a-f0-9]{64}$/);
			const record = (kind: string, offset: number) => ({
				kind,
				format: "external-export.v1",
				projection: "comparison.v1",
				history,
				export_id,
				offset,
			});
			const trial = (offset: number) => ({
				...record("trial", offset),
				position: offset + 1,
				arm: "control",
				item_key: "z",
				trial_index: offset,
				category: "basic",
			});
			const failed = { attempt_index: 7, outcome: "failed", scores: [] };
			const measured = {
				attempt_index: 2,
				outcome: "measured",
				scores: [scores[1], scores[0]],
			};
			expect(rows).toEqual([
				{
					...record("export_manifest", 0),
					scope_ref,
					run_id: all.run_id,
					source: "client_reported",
					predecessor_id: null,
					created_at: created,
					sealed_at: sealed,
					state: "sealed_partial",
					definition_count: 2,
					item_count: 2,
					planned: 3,
					manifest: pins,
				},
				{ ...record("metric_definition", 0), ...definitions[1] },
				{ ...record("metric_definition", 1), ...definitions[0] },
				{ ...record("item", 0), ...items[0] },
				{ ...record("item", 1), ...items[1] },
				{
					...trial(0),
					missing: false,
					latest_attempt_index: 7,
					attempts: history === "all" ? [failed, measured] : [failed],
				},
				{
					...trial(1),
					missing: true,
					latest_attempt_index: null,
					attempts: [],
				},
				{
					...trial(2),
					missing: false,
					latest_attempt_index: 0,
					attempts: [{ ...measured, attempt_index: 0 }],
				},
				{
					...record("export_end", 0),
					definition_count: 2,
					item_count: 2,
					trial_count: 3,
					observed_count: 2,
					missing_count: 1,
					attempt_count: history === "all" ? 3 : 2,
					record_count: 9,
				},
			]);
			for (const marker of [
				actor,
				trace,
				span,
				organization_id,
				project_id,
				"retry-",
				"batch-",
				"seal-",
			])
				expect(bytes).not.toContain(marker);
		}
		expect(lookup).not.toHaveBeenCalled();
	} finally {
		lookup.mockRestore();
	}
});

test("sealed export retries exactly across windows and never sends an end for an interrupted complete run", async () => {
	const prior = await fixture(1, [], "partial");
	const current = await fixture(
		21,
		Array.from({ length: 21 }, (_, i) => [
			i + 1,
			0,
			i ? "excluded" : "unavailable",
		]),
		"complete",
		{ predecessor: prior.run_id },
	);
	const cursor = await trials(current);
	const options = { cursor, limit: 20 };
	const first = await readExternalExportPage(db, current, options);
	const { export_id } = JSON.parse(first.bytes.toString().split("\n")[0]!);
	expect(first.bytes.toString()).not.toContain("export_end");
	expect(first.next_cursor).not.toBeNull();
	expect(
		await readExternalExportPage(db, { ...current, export_id }, options),
	).toEqual(first);
	await expect(
		readExternalExportPage(db, { ...prior, export_id }, start),
	).rejects.toThrow("WRONG_REVISION");
	const last = await readExternalExportPage(db, current, {
		cursor: first.next_cursor,
		limit: 1,
	});
	expect(last.next_cursor).toBeNull();
	expect(last.bytes.toString()).toContain('"position":21');
	expect(last.bytes.toString()).toContain('"attempt_count":21');
	const bytes = await download(current, 7);
	expect(bytes).toContain('"state":"sealed_complete"');
	expect(bytes).toContain(`"predecessor_id":"${prior.run_id}"`);
	expect(bytes).toBe(await download(current, 20));
	expect(await download(prior, 20)).toContain(
		'"observed_count":0,"missing_count":1,"attempt_count":0',
	);
	for (const wrong of [prior, { ...current, history: "latest" as const }])
		await expect(
			readExternalExportPage(db, wrong, { cursor, limit: 1 }),
		).rejects.toThrow("WRONG_REVISION");
});

test("sealed export requires a transaction, active scoped run, actual seal and scoped sealed predecessor", async () => {
	const current = await fixture(1, [], "partial");
	const uploading = await fixture(1, [], "uploading");
	const invalid = await fixture(1, [], "partial", {
		predecessor: uploading.run_id,
	});
	const idle = await pool.connect();
	const query = spyOn(idle, "query");
	try {
		await expect(readExternalExportPage(idle, current, start)).rejects.toThrow(
			"INCOMPLETE_EXPORT",
		);
		expect(query).not.toHaveBeenCalled();
	} finally {
		query.mockRestore();
		idle.release();
	}
	for (const wrong of [
		uploading,
		invalid,
		{ ...current, organization_id: randomUUID() },
		{ ...current, project_id: other },
		{ ...current, run_id: randomUUID() },
	])
		await expect(readExternalExportPage(db, wrong, start)).rejects.toThrow(
			"INCOMPLETE_EXPORT",
		);
	await db.query("SAVEPOINT archive");
	try {
		await db.query(
			"UPDATE projects SET status='archived',archived_at=now(),archived_by='admin' WHERE id=$1",
			[project_id],
		);
		await expect(readExternalExportPage(db, current, start)).rejects.toThrow(
			"INCOMPLETE_EXPORT",
		);
	} finally {
		await db.query("ROLLBACK TO archive");
	}
	expect(
		(await readExternalExportPage(db, current, start)).bytes.length,
	).toBeGreaterThan(0);
});

test("sealed export withholds the manifest on missing stored plan positions or unsupported declarations", async () => {
	const incomplete = await fixture(2, [], "partial", { cells: 1 });
	await expect(readExternalExportPage(db, incomplete, start)).rejects.toThrow(
		"COUNT_MISMATCH",
	);
	for (const bad of [
		JSON.stringify({ ...manifest, extra: "not-exportable" }),
		JSON.stringify({
			...manifest,
			definitions: [{ ...definitions[1], allowed_values: [0] }],
		}).replace("[0]", "[1e-400]"),
	]) {
		const current = await fixture(1, [], "partial", { manifest: bad });
		await expect(readExternalExportPage(db, current, start)).rejects.toThrow(
			"INVALID_MANIFEST",
		);
	}
});

test("sealed export checks even withheld scores but not unrequested positions or superseded payloads", async () => {
	for (const bad of [
		JSON.stringify([{ ...scores[1], unit: "seconds" }]),
		JSON.stringify([{ ...scores[1], value: 1 }]).replace(
			'"value":1',
			'"value":1.00000000000000001',
		),
	]) {
		const current = await fixture(
			3,
			[
				[1, 1, "measured"],
				[2, 0, "excluded"],
				[3, 7, "failed"],
				[3, 0, "measured", bad],
			],
			"complete",
		);
		const cursor = await trials(current);
		const first = await readExternalExportPage(db, current, {
			cursor,
			limit: 1,
		});
		const byteLimit = first.bytes.length;
		expect(
			await readExternalExportPage(db, current, {
				cursor,
				limit: 2,
				byteLimit,
			}),
		).toEqual(first);
		await expect(
			readExternalExportPage(db, current, { cursor, limit: 3, byteLimit }),
		).rejects.toThrow("INVALID_ATTEMPT");
		expect(await download({ ...current, history: "latest" }, 20)).toContain(
			'"attempt_count":3',
		);
	}
});

test("sealed export rejects oversized stored JSON before projection without exposing payloads", async () => {
	const large = await fixture(1, [], "partial", {
		manifest: JSON.stringify({
			...manifest,
			extra: "x".repeat(2 * 1024 * 1024),
		}),
	});
	await expect(readExternalExportPage(db, large, start)).rejects.toThrow(
		"INCOMPLETE_EXPORT",
	);
	const oversized = JSON.stringify([
		{ ...scores[0], extra: "x".repeat(16384) },
	]);
	const current = await fixture(1, [[1, 0, "measured", oversized]], "complete");
	const cursor = await trials(current);
	const failure = await readExternalExportPage(db, current, {
		cursor,
		limit: 1,
	}).catch((error: Error) => error);
	expect(failure).toBeInstanceOf(Error);
	expect(failure).toMatchObject({
		message: "INCOMPLETE_EXPORT",
		stack: "INCOMPLETE_EXPORT",
	});
	expect(failure).not.toHaveProperty("cause");
});

test("sealed export reads only selected score rows and resumes at the first whole withheld trial", async () => {
	const values = [Number.MIN_VALUE, -1.2e-7, 1.25, Number.MAX_SAFE_INTEGER];
	const metrics = Array.from({ length: 16 }, (_, i) => ({
		name: `Metric${String(i).padStart(2, "0")}`.padEnd(48, "x"),
		type: "numeric",
		unit: "milliseconds",
	}));
	const data = JSON.stringify(
		metrics.map((d, i) => ({ ...d, value: values[i % values.length] })),
	);
	const current = await fixture(
		21,
		Array.from({ length: 21 * 8 }, (_, i) => [
			1 + Math.floor(i / 8),
			i % 8,
			"measured",
			data,
		]),
		"complete",
		{ manifest: JSON.stringify({ ...manifest, definitions: metrics }) },
	);
	for (const history of ["all", "latest"] as const) {
		const selection = { ...current, history };
		const query = spyOn(db, "query");
		try {
			const cursor = await trials(selection);
			for (const [sql] of query.mock.calls)
				expect(sql).not.toMatch(/\bscores\b/);
			query.mockClear();
			const page = await readExternalExportPage(db, selection, {
				cursor,
				limit: 20,
			});
			const results = (await Promise.all(
				query.mock.results.map((r) => r.value),
			)) as QueryResult[];
			const attempts = results.flatMap((result) =>
				result.rows.filter((row) => "scores" in row),
			);
			expect(attempts).toHaveLength(history === "all" ? 160 : 20);
			expect(attempts.at(-1)?.position).toBe(20);
			for (const [sql] of query.mock.calls)
				expect(sql).not.toMatch(
					/trace_id|observation_id|actor_id|batch_id|retry_key|received_at/,
				);
			expect(page.bytes.length).toBeLessThanOrEqual(262144);
			const lines = page.bytes.toString().trimEnd().split("\n");
			if (history === "all") expect(lines.length).toBeLessThan(20);
			const first = JSON.parse(lines[0]!);
			expect(first.attempts[0].scores).toHaveLength(16);
			expect(first.attempts[0].scores[0].value).toBe(Number.MIN_VALUE);
			expect(first.attempts[0].scores[1].value).toBe(-1.2e-7);
			const next = await readExternalExportPage(db, selection, {
				cursor: page.next_cursor,
				limit: 1,
			});
			expect(JSON.parse(next.bytes.toString().split("\n")[0]!).position).toBe(
				lines.length + 1,
			);
		} finally {
			query.mockRestore();
		}
	}
});
