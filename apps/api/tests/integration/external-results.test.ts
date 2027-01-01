import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runner } from "node-pg-migrate";
import { type ClickHouseClient, createClient } from "@clickhouse/client";
import Ajv2020 from "ajv/dist/2020.js";
import { Client, Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate";
import { ch, closeClickHouseClient } from "../../src/db/clickhouse";
import {
	externalEvidence,
	type ExternalOperation,
} from "../../src/db/external-evaluation-runs";
import { sealWindow } from "../../src/db/external-history";
import {
	LocalCredentialStore,
	provisionLocalBootstrap,
} from "../../src/db/local-credentials";
import { migrate } from "../../src/db/migrate";
import { createOtlpCredential } from "../../src/db/otlp-credentials";
import { pgPool, authenticationPool } from "../../src/db/postgres";
import {
	createExternal,
	externalReceipt,
	appendExternal,
} from "../../src/schemas/external-evaluation-runs";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores";

const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const organization = randomUUID(),
	project = randomUUID(),
	other = randomUUID(),
	localOrganization = randomUUID();
const root = "/v1/external-evaluation-runs";
const credentials = ["admin", "writer"].map((username) => ({
	username,
	password: randomUUID(),
	organization_id: organization,
}));
const [adminAuth, writerAuth] = credentials.map(
	({ username, password }) =>
		`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
);
const keys = [
	"DATABASE_URL",
	"CLICKHOUSE_URL",
	"CLICKHOUSE_DB",
	"CLICKHOUSE_USER",
	"CLICKHOUSE_PASSWORD",
	"GLASSHOUSE_BASIC_AUTH_CREDENTIALS",
	"GLASSHOUSE_DEFAULT_ORGANIZATION_ID",
];
const original = new Map(keys.map((key) => [key, process.env[key]]));
let admin: Pool, clickAdmin: ClickHouseClient, pool: Pool, writer: string;
let pgOid: number | undefined, chUuid: string | undefined;
let app: ReturnType<typeof import("../../src/index").createApiApp>;
let server: ReturnType<typeof Bun.serve>;

async function pgIdentity(name: string) {
	return (
		await admin.query(
			`SELECT oid, datdba=current_user::regrole AS owned,
		 NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=$1) AS idle
		 FROM pg_database WHERE datname=$1`,
			[name],
		)
	).rows[0];
}

async function createPg(name: string): Promise<number> {
	await admin.query(`CREATE DATABASE ${name}`);
	const db = await pgIdentity(name);
	expect(db).toMatchObject({ owned: true, idle: true });
	return db.oid;
}

async function dropPg(name: string, oid: number) {
	expect(await pgIdentity(name)).toEqual({ oid, owned: true, idle: true });
	await admin.query(`DROP DATABASE ${name}`);
	expect(await pgIdentity(name)).toBeUndefined();
	console.info("external.fixture.removed", "postgres", name, oid);
}

async function clickIdentity() {
	const result = await clickAdmin.query({
		query: `SELECT toString(uuid) AS id,
		 (SELECT count() FROM system.processes WHERE current_database={db:String})=0 AS idle
		 FROM system.databases WHERE name={db:String}`,
		query_params: { db: database },
		format: "JSONEachRow",
	});
	return (await result.json<{ id: string; idle: number }>())[0];
}

beforeAll(async () => {
	const config = otlpDisposableDatastores(process.env, database);
	admin = new Pool({ connectionString: config.postgresAdminUrl });
	pgOid = await createPg(database);
	clickAdmin = createClient(config.clickhouseAdminOptions);
	await clickAdmin.command({ query: `CREATE DATABASE ${database}` });
	chUuid = (await clickIdentity())?.id;
	expect(chUuid).toBeString();
	expect(chUuid).not.toBe("00000000-0000-0000-0000-000000000000");
	Object.assign(process.env, {
		DATABASE_URL: config.postgresUrl,
		CLICKHOUSE_URL: config.clickhouseOptions.url,
		CLICKHOUSE_DB: database,
		CLICKHOUSE_USER: config.clickhouseOptions.username,
		CLICKHOUSE_PASSWORD: config.clickhouseOptions.password,
		GLASSHOUSE_BASIC_AUTH_CREDENTIALS: JSON.stringify(credentials),
	});
	pool = pgPool();
	expect((await pool.query("SELECT current_database() AS db")).rows[0].db).toBe(
		database,
	);
	const selected = await ch().query({
		query: "SELECT currentDatabase() AS db",
		format: "JSONEachRow",
	});
	expect((await selected.json<{ db: string }>())[0]?.db).toBe(database);
	await migrate();
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
	await pool.query(
		`WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES ($1,'External',$1::uuid::text,$2) RETURNING id)
 INSERT INTO projects(id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM o`,
		[organization, other],
	);
	await pool.query(
		"INSERT INTO projects(id,organization_id,name,slug) VALUES ($1,$2,'Synthetic','synthetic')",
		[project, organization],
	);
	await bootstrapAuthorization({
		...process.env,
		GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
		GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: "admin",
	});
	writer = (
		await pool.query(
			`INSERT INTO organization_actor_roles(organization_id,actor_id,role) SELECT organization_id,actor_id,'user' FROM actor_identities WHERE organization_id=$1 AND canonical_subject='writer' RETURNING actor_id`,
			[organization],
		)
	).rows[0].actor_id;
	const { createApiApp } = await import("../../src/index");
	process.env.GLASSHOUSE_DEFAULT_ORGANIZATION_ID = localOrganization;
	app = createApiApp();
	server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
}, 60000);

afterAll(async () => {
	try {
		await server?.stop(true);
		await closeClickHouseClient();
		await pool?.end();
		if (app) await authenticationPool().end();
	} finally {
		try {
			if (chUuid) {
				expect(await clickIdentity()).toEqual({ id: chUuid, idle: 1 });
				await clickAdmin.command({ query: `DROP DATABASE ${database} SYNC` });
				expect(await clickIdentity()).toBeUndefined();
				console.info(
					"external.fixture.removed",
					"clickhouse",
					database,
					chUuid,
				);
			}
		} finally {
			if (pgOid) await dropPg(database, pgOid);
			await clickAdmin?.close();
			await admin?.end();
			for (const [key, value] of original) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}
}, 30000);

const cell = { arm: "control", item_key: "case-1", trial_index: 0 };
const nextCell = { ...cell, arm: "variant" };
const manifest = {
	version: "external.v1",
	runner: "atlas-v1",
	scorer: "judge-v2",
	host: "rig-1",
	model: "model-1",
	options: "defaults-v1",
	corpus: "sample",
	revision: "r2",
	protocol: "cold-v1",
	arms: [
		{ arm: "control", build: "b1" },
		{ arm: "variant", build: "b2" },
	],
	items: [{ item_key: "case-1", category: "basic" }],
	definitions: [
		{ name: "exact", type: "boolean" },
		{ name: "latency", type: "numeric", unit: "ms" },
		{ name: "class", type: "categorical", allowed_values: ["a", "b"] },
	],
};
const input = { manifest, cells: [cell, nextCell] };
const measured = {
	...cell,
	attempt_index: 1,
	outcome: "measured",
	scores: [
		{ name: "exact", type: "boolean", value: false },
		{ name: "latency", type: "numeric", unit: "ms", value: 0 },
		{ name: "class", type: "categorical", value: "a" },
	],
};
const batch = { attempts: [measured] };
const coverage = {
	planned: 2,
	observed: 0,
	eligible: 0,
	excluded: 0,
	missing: 2,
	failed: 0,
	unavailable: 0,
};
function request(
	path = "",
	body?: unknown,
	key: string = randomUUID(),
	scope: string = project,
	auth = writerAuth,
	query = "",
) {
	return app.request(`${root}${path}?project_id=${scope}${query}`, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			authorization: auth!,
			"content-type": "application/json",
			"idempotency-key": key,
		},
		body:
			body === undefined
				? undefined
				: typeof body === "string"
					? body
					: JSON.stringify(body),
	});
}
async function ok(response: Response, status = 200) {
	expect(response.status).toBe(status);
	expect(response.headers.get("cache-control")).toBe("no-store");
	return (await response.json()) as Record<string, any>;
}

test("external list reads only current Project evidence", async () => {
	expect(await ok(await request())).toEqual({ items: [], next_cursor: null });
});

test("external create pins the matrix with current Actor and immutable retry identity", async () => {
	const key = randomUUID();
	const responses = await Promise.all([
		request("", input, key),
		request("", { cells: input.cells, manifest }, key),
	]);
	expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
	const results = await Promise.all(responses.map((r) => ok(r, r.status)));
	const id = results[0]!.run.id;
	for (const result of results)
		expect(result.run).toMatchObject({
			id,
			project_id: project,
			reported_by_actor_id: writer,
			source: "client_reported",
			state: "uploading",
			coverage,
			manifest,
		});
	expect((await request("", { ...input, cells: [cell] }, key)).status).toBe(
		409,
	);
	expect(await ok(await request(`/${id}`))).toMatchObject({
		id,
		manifest,
		coverage,
	});
	expect((await request(`/${id}`, undefined, key, other)).status).toBe(404);
	expect((await request(`/${id}/trials`, undefined, key, other)).status).toBe(
		404,
	);
	const page = await ok(await request(`/${id}/trials`));
	expect(page).toMatchObject({
		run_id: id,
		project_id: project,
		state: "uploading",
		coverage,
	});
	expect(page.items).toMatchObject([
		{ ...cell, attempts: [], latest_attempt_index: null },
		{ ...nextCell, attempts: [], latest_attempt_index: null },
	]);
	expect((await ok(await request())).items).toMatchObject([{ id, coverage }]);
});

test("external append is atomic, ordered by index, replayable after seal and never executes work", async () => {
	const {
		run: { id },
	} = await ok(await request("", input), 201);
	const path = `/${id}/attempts/batch`,
		seal = `/${id}/seal`;
	const key = randomUUID();
	const attempts = await Promise.all([
		request(path, batch, key),
		request(path, batch, key),
	]);
	expect(attempts.map((r) => r.status).sort()).toEqual([200, 201]);
	const receipts = await Promise.all(attempts.map((r) => ok(r, r.status)));
	expect(receipts[0]!.attempt_ids).toEqual(receipts[1]!.attempt_ids);
	expect(
		(
			await request(
				path,
				{ attempts: [{ ...measured, attempt_index: 0 }] },
				key,
			)
		).status,
	).toBe(409);
	expect((await request(path, batch)).status).toBe(409);
	expect((await request(path, batch, key, project, adminAuth)).status).toBe(
		409,
	);
	const sibling = await ok(await request("", input), 201);
	expect(
		(await request(`/${sibling.run.id}/attempts/batch`, batch, key)).status,
	).toBe(409);
	expect((await request(seal, { mode: "complete" })).status).toBe(409);
	const first = {
		...measured,
		attempt_index: 0,
		scores: [{ name: "exact", type: "boolean", value: true }],
	};
	const excluded = {
		...nextCell,
		attempt_index: 0,
		outcome: "excluded",
		scores: [],
	};
	expect((await request(path, { attempts: [first, measured] })).status).toBe(
		409,
	);
	expect(
		(
			await request(path, {
				attempts: [first, { ...excluded, item_key: "outside" }],
			})
		).status,
	).toBe(400);
	await ok(await request(path, { attempts: [first, excluded] }), 201);
	const sealKey = randomUUID();
	const sealed = await ok(await request(seal, { mode: "complete" }, sealKey));
	expect((await request(seal, { mode: "partial" }, sealKey)).status).toBe(409);
	expect(
		(await request(`/${sibling.run.id}/seal`, { mode: "partial" }, sealKey))
			.status,
	).toBe(409);
	expect(sealed.run).toMatchObject({
		state: "sealed_complete",
		sealed_by_actor_id: writer,
		coverage: {
			...coverage,
			observed: 2,
			eligible: 1,
			excluded: 1,
			missing: 0,
		},
	});
	expect(
		(await ok(await request(seal, { mode: "complete" }, sealKey))).run,
	).toEqual(sealed.run);
	expect((await ok(await request(path, batch, key))).attempt_ids).toEqual(
		receipts[0]!.attempt_ids,
	);
	expect(
		(await request(path, { attempts: [{ ...measured, attempt_index: 2 }] }))
			.status,
	).toBe(409);
	const page = await ok(await request(`/${id}/trials`));
	expect(page.items[0]).toMatchObject({
		latest_attempt_index: 1,
		attempts: [
			{ ...measured, trace: null, reported_by_actor_id: writer },
			{ ...first, trace: null },
		],
	});
	expect(
		(
			await pool.query(
				"SELECT count(*)::int AS n FROM evaluation_runs WHERE project_id=$1",
				[project],
			)
		).rows[0].n,
	).toBe(0);
});

test("external bounds, strict typed values, units and selectors are enforced before persistence", async () => {
	const { secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: project,
		created_by_actor_id: writer,
		name: "ingest",
	});
	for (const body of [input, undefined])
		expect(
			(await request("", body, randomUUID(), project, `Bearer ${secret}`))
				.status,
		).toBe(401);
	for (const invalid of [
		{ ...input, is_pass: true },
		{ ...input, reported_by_actor_id: writer },
		{ ...input, manifest: { ...manifest, host: "sk-synthetic" } },
		{ ...input, manifest: { ...manifest, protocol: "not a label" } },
		{
			...input,
			manifest: { ...manifest, items: [...manifest.items, ...manifest.items] },
		},
		{
			...input,
			manifest: {
				...manifest,
				definitions: [...manifest.definitions, ...manifest.definitions],
			},
		},
		{ ...input, cells: [cell, cell] },
		{ ...input, cells: [{ ...cell, arm: "unknown" }] },
		{ ...input, cells: Array(10001).fill(cell) },
		"{",
	]) {
		expect((await request("", invalid)).status).toBe(400);
	}
	expect((await request("", input, "")).status).toBe(400);
	expect(
		(
			await app.request(`${root}?project_id=${project}`, {
				headers: {
					authorization: writerAuth!,
					"x-glasshouse-project-id": other,
				},
			})
		).status,
	).toBe(400);
	expect(
		(await request("", " ".repeat(1048576) + JSON.stringify(input))).status,
	).toBe(413);
	for (const extra of [
		`&project_id=${other}`,
		"&limit=0",
		"&cursor=bad",
		"&cursor=" + "a".repeat(400),
		"&offset=1",
	])
		expect(
			(await request("", undefined, randomUUID(), project, writerAuth, extra))
				.status,
		).toBe(400);
	const {
		run: { id },
	} = await ok(await request("", input), 201);
	const path = `/${id}/attempts/batch`;
	expect((await request(path, { attempts: [measured, measured] })).status).toBe(
		409,
	);
	const restricted = await ok(
		await request("", {
			...input,
			manifest: {
				...manifest,
				definitions: [
					{
						name: "latency",
						type: "numeric",
						unit: "ms",
						allowed_values: [0, 1],
					},
				],
			},
		}),
		201,
	);
	for (const value of [2, 0]) {
		const response = await request(`/${restricted.run.id}/attempts/batch`, {
			attempts: [
				{
					...measured,
					scores: [{ name: "latency", type: "numeric", unit: "ms", value }],
				},
			],
		});
		expect(response.status).toBe(value === 0 ? 201 : 400);
	}
	for (const change of [
		{ attempt_index: 8 },
		{ outcome: "pending" },
		{ outcome: "excluded" },
		{ scores: [] },
		{ scores: [{ name: "class", type: "categorical", value: "c" }] },
		{ scores: [{ name: "exact", type: "numeric", value: 0 }] },
		{ scores: [{ name: "latency", type: "numeric", value: 1 }] },
		{ scores: [{ name: "latency", type: "numeric", value: 1, unit: "s" }] },
		{ scores: [{ name: "unknown", type: "numeric", value: 1 }] },
		{ scores: [measured.scores[0], measured.scores[0]] },
		{ trace: { observation_id: "c".repeat(16) } },
		{ trace: null },
		{ trace: { trace_id: "0".repeat(32) } },
		{ details: "synthetic-marker" },
	]) {
		const res = await request(path, { attempts: [{ ...measured, ...change }] });
		expect(res.status).toBe(400);
		expect(await res.text()).not.toContain("synthetic-marker");
	}
	expect(
		(
			await request(
				path,
				JSON.stringify(batch).replace('"value":0', '"value":1e400'),
			)
		).status,
	).toBe(400);
	expect(
		(await request(path, { attempts: Array(101).fill(measured) })).status,
	).toBe(400);
	expect((await request(path, batch, randomUUID(), other)).status).toBe(404);
	expect(
		(await request(`/${id}/seal`, { mode: "partial" }, randomUUID(), other))
			.status,
	).toBe(404);
	expect((await ok(await request(`/${id}`))).coverage).toEqual(coverage);
});

test("external partial, unavailable and failed are distinct; successor and cursor scope stay pinned", async () => {
	const {
		run: { id },
	} = await ok(
		await request("", {
			manifest,
			cells: [cell, nextCell, { ...cell, trial_index: 1 }],
		}),
		201,
	);
	const correction = { ...input, predecessor_id: id };
	expect((await request("", correction)).status).toBe(409);
	const receipt = await ok(
		await request(`/${id}/attempts/batch`, {
			attempts: [
				{ ...cell, attempt_index: 2, outcome: "failed", scores: [] },
				{ ...nextCell, attempt_index: 0, outcome: "unavailable", scores: [] },
			],
		}),
		201,
	);
	expect(receipt.run.coverage).toEqual({
		...coverage,
		planned: 3,
		observed: 2,
		failed: 1,
		unavailable: 1,
		missing: 1,
	});
	expect(
		(await ok(await request(`/${id}/seal`, { mode: "partial" }))).run.state,
	).toBe("sealed_partial");
	expect((await request("", correction, randomUUID(), other)).status).toBe(404);
	const successor = (await ok(await request("", correction), 201)).run;
	expect(successor.predecessor_id).toBe(id);
	const page = (path: string, cursor: string, scope: string = project) =>
		request(
			path,
			undefined,
			randomUUID(),
			scope,
			writerAuth,
			`&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
		);
	const path = `/${id}/trials`;
	const first = await ok(await page(path, ""));
	expect(first.items[0]).toMatchObject(cell);
	expect(
		(await ok(await page(path, first.next_cursor))).items[0],
	).toMatchObject(nextCell);
	expect(
		(await page(`/${successor.id}/trials`, first.next_cursor)).status,
	).toBe(400);
	expect((await page("", first.next_cursor)).status).toBe(400);
	const list = await ok(await page("", ""));
	expect(list.items[0].id).toBe(successor.id);
	expect((await ok(await page("", list.next_cursor))).items[0].id).toBe(id);
	expect((await page("", list.next_cursor, other)).status).toBe(400);
});

test("external private references resolve only live scoped trace and exact child", async () => {
	const {
		run: { id },
	} = await ok(await request("", input), 201);
	const trace = { trace_id: "d".repeat(32), observation_id: "b".repeat(16) };
	const read = async () =>
		(await ok(await request(`/${id}/trials`))).items[0].attempts[0].trace;
	const payload = {
		attempts: [
			{ ...measured, trace },
			{ ...measured, ...nextCell, trace: { trace_id: trace.trace_id } },
		],
	};
	const key = randomUUID();
	const receipt = await ok(
		await request(`/${id}/attempts/batch`, payload, key),
		201,
	);
	expect(JSON.stringify(receipt)).not.toContain(trace.trace_id);
	expect(await read()).toBeNull();
	const base = {
		organization_id: organization,
		project_id: project,
		start_time: "2026-01-01 01:02:03",
		trace_id: trace.trace_id,
	};
	await ch().insert({
		table: "traces",
		format: "JSONEachRow",
		values: [base, { ...base, project_id: other }],
	});
	const obs = { ...base, observation_id: trace.observation_id, type: "span" };
	await ch().insert({
		table: "observations",
		format: "JSONEachRow",
		values: [
			{ ...obs, project_id: other },
			{ ...obs, trace_id: "e".repeat(32) },
		],
	});
	expect(await read()).toBeNull();
	await ch().insert({
		table: "observations",
		format: "JSONEachRow",
		values: [obs],
	});
	expect(await read()).toEqual(trace);
	expect(
		(await ok(await request(`/${id}/trials`))).items[1].attempts[0].trace,
	).toEqual({ trace_id: trace.trace_id });
	await ok(await request(`/${id}/seal`, { mode: "complete" }));
	const sealedEvidence = async () => {
		const run = await ok(await request(`/${id}`));
		const trials = await ok(await request(`/${id}/trials`));
		for (const item of trials.items) {
			for (const attempt of item.attempts) delete attempt.trace;
		}
		return { run, trials };
	};
	const sealed = await sealedEvidence();
	const session = async () => {
		const params = new URLSearchParams({
			project_id: project,
			"filter[session_id]": "late",
			"filter[time.from]": "2026-01-01T01:02:03Z",
			"filter[time.to]": "2026-01-01T01:02:03Z",
		});
		const result = await app.request(`/v1/session-usage?${params}`, {
			headers: { authorization: writerAuth! },
		});
		expect(result.status).toBe(200);
		return result.json();
	};
	expect(await session()).toMatchObject({ observations: 0 });
	await ch().insert({
		table: "observations",
		format: "JSONEachRow",
		values: [
			{
				...obs,
				span_rank: "late",
				discovery: ["session_id=late"],
				session_attribution_version: 1,
				session_attribution_state: "span_underscore",
			},
		],
	});
	expect(await session()).toMatchObject({
		observations: 1,
		status: "no_measurement",
	});
	expect(await sealedEvidence()).toEqual(sealed);
	await ch().command({
		query:
			"ALTER TABLE traces DELETE WHERE organization_id={org:String} AND project_id={project:String} SETTINGS mutations_sync=1",
		query_params: { org: organization, project },
	});
	expect(await read()).toBeNull();
	await ch().command({
		query:
			"ALTER TABLE observations DELETE WHERE organization_id={org:String} AND project_id={project:String} AND trace_id={trace:String} SETTINGS mutations_sync=1",
		query_params: { org: organization, project, trace: trace.trace_id },
	});
	expect(await session()).toMatchObject({ observations: 0 });
	expect(await sealedEvidence()).toEqual(sealed);
	expect((await ok(await request(`/${id}`))).coverage.eligible).toBe(2);
	expect(
		(await ok(await request(`/${id}/attempts/batch`, payload, key)))
			.attempt_ids,
	).toEqual(receipt.attempt_ids);
}, 15000);

function migrateFixture(url: string) {
	return Bun.spawn(["bun", "--no-env-file", "run", "db:migrate"], {
		cwd: resolve(import.meta.dir, "../.."),
		env: {
			...process.env,
			DATABASE_URL: url,
			GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
			GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: "admin",
		},
		stdout: "inherit",
		stderr: "ignore",
	}).exited;
}

async function priorLedger(url: string, through: number, applied = 0) {
	const dir = resolve(import.meta.dir, "../../../../infra/db/migrations");
	const files = (await readdir(dir)).filter(
		(f: string) => f.endsWith(".sql") && Number(f.split("_")[0]) <= through,
	);
	await runner({
		databaseUrl: url,
		dir,
		direction: "up",
		migrationsTable: "pgmigrations",
		migrationLoaderStrategies: [{ extensions: [".sql"], loader: "sql" }],
		count: files.length - applied,
		singleTransaction: true,
		log: () => {},
	});
}

test("external fresh and populated 90063 upgrade apply and replay through the production ledger", async () => {
	const assertions = (
		await Promise.all(
			[90066, 90067].map((number) =>
				readFile(
					resolve(
						import.meta.dir,
						`../../../../infra/scripts/test-db-migrations-${number}.assert.sql`,
					),
					"utf8",
				),
			),
		)
	).join("\n");
	await pool.query(assertions);
	await migrate();
	const index = `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
 WHERE indexrelid=to_regclass('external_evaluation_history') AND indisvalid AND indisready`;
	const fresh = (await pool.query(index)).rows;
	expect(fresh).toHaveLength(1);
	expect(fresh[0].definition).toEndWith(
		"external_evaluation_seals USING btree (organization_id, project_id, sealed_at DESC, run_id DESC)",
	);
	const db = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
	const config = otlpDisposableDatastores(process.env, db);
	const oid = await createPg(db);
	const upgrade = new Pool({ connectionString: config.postgresUrl });
	try {
		expect(
			(await upgrade.query("SELECT current_database() AS db")).rows[0].db,
		).toBe(db);
		await priorLedger(config.postgresUrl, 90063);
		await upgrade.query(
			`WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES ($1,'Upgrade',$1::uuid::text,$2) RETURNING id) INSERT INTO projects(id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM o`,
			[organization, project],
		);
		expect(
			(
				await upgrade.query(
					"SELECT to_regclass('external_evaluation_runs') AS relation",
				)
			).rows[0].relation,
		).toBeNull();
		for (let i = 0; i < 2; i++) {
			expect(await migrateFixture(config.postgresUrl)).toBe(0);
			expect((await upgrade.query(index)).rows).toEqual(fresh);
			expect(
				(
					await upgrade.query(
						"SELECT count(*)::int AS n FROM pgmigrations WHERE name='90068_external_evaluation_history'",
					)
				).rows[0].n,
			).toBe(1);
			expect(
				(
					await upgrade.query(
						"SELECT count(*)::int AS n FROM pgmigrations WHERE name='90066_external_evaluation_runs'",
					)
				).rows[0].n,
			).toBe(1);
			expect(
				(
					await upgrade.query(
						"SELECT count(*)::int AS n FROM pgmigrations WHERE name='90067_external_export_page_audit_events'",
					)
				).rows[0].n,
			).toBe(1);
			expect(
				(
					await upgrade.query("SELECT name FROM organizations WHERE id=$1", [
						organization,
					])
				).rows[0].name,
			).toBe("Upgrade");
			expect(
				(
					await upgrade.query(
						"SELECT count(*)::int AS n FROM external_evaluation_runs",
					)
				).rows[0].n,
			).toBe(0);
			await upgrade.query(assertions);
		}
	} finally {
		await upgrade.end();
		await dropPg(db, oid);
	}
}, 60000);

async function assertRevisionStorage(db: Pool) {
	const sql = await readFile(
		resolve(
			import.meta.dir,
			"../../../../infra/scripts/test-db-migrations-90069.assert.sql",
		),
		"utf8",
	);
	await db.query(sql);
	console.info(
		"revision.storage",
		"90069 scoped FK, index, 23503/23505/23514 and guarded cascade verified",
	);
}

test("external revision status enforces fresh projection constraints and guarded cleanup", async () => {
	await assertRevisionStorage(pool);
});

async function waitForRunLock(
	db: Pool,
	mode: string,
	blocker: number,
): Promise<number> {
	const deadline = performance.now() + 10000;
	do {
		const { rows } = await db.query(
			`SELECT pid FROM pg_locks
		 WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
		 AND relation='external_evaluation_runs'::regclass AND NOT granted AND mode=$1
		 AND $2=ANY(pg_blocking_pids(pid))`,
			[mode, blocker],
		);
		if (rows[0]) {
			console.info(
				"revision.ordering",
				mode,
				rows[0].pid,
				"blocked by",
				blocker,
			);
			return rows[0].pid;
		}
	} while (performance.now() < deadline);
	throw new Error(`Missing ${mode} waiter`);
}

test("external revision status upgrades populated 90067 across queued application inserts and replay", async () => {
	const name = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
	const { postgresUrl } = otlpDisposableDatastores(process.env, name);
	const oid = await createPg(name);
	const db = new Pool({ connectionString: postgresUrl });
	try {
		expect(
			(await db.query("SELECT current_database() AS name")).rows[0].name,
		).toBe(name);
		await priorLedger(postgresUrl, 90067);
		const ledger = async () =>
			(await db.query("SELECT * FROM pgmigrations ORDER BY id")).rows;
		const landed = await ledger();
		expect(landed.at(-1).name).toBe("90067_external_export_page_audit_events");
		const historyIndex = async () =>
			(
				await db.query(
					"SELECT to_regclass('external_evaluation_history') AS history",
				)
			).rows[0].history;
		expect(await historyIndex()).toBeNull();
		expect(
			(
				await db.query(
					"SELECT to_regclass('external_evaluation_revision_keys') AS keys",
				)
			).rows[0].keys,
		).toBeNull();
		await db.query(
			`WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES ($1,'Upgrade',$1::uuid::text,$2) RETURNING id)
		 INSERT INTO projects(id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM o`,
			[organization, project],
		);
		await db.query(
			"INSERT INTO projects(id,organization_id,name,slug) VALUES ($1,$2,'Sibling','sibling')",
			[other, organization],
		);
		await bootstrapAuthorization({
			...process.env,
			DATABASE_URL: postgresUrl,
			GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
			GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: "admin",
		});
		const actorId = (
			await db.query(
				"SELECT actor_id FROM actor_identities WHERE organization_id=$1 AND canonical_subject='admin'",
				[organization],
			)
		).rows[0].actor_id;
		const execute = (op: ExternalOperation) =>
			externalEvidence(
				db,
				{ actor: "admin", actorId, organizationId: organization },
				{ project_id: project },
				op,
			);
		const create = async (key: string, plan: typeof manifest = declared) =>
			externalReceipt.parse(
				await execute({
					kind: "create",
					key,
					input: createExternal.parse({ manifest: plan, cells: [cell] }),
				}),
			).run;
		const upload = await create("upload");
		const partial = await create("partial");
		const complete = await create("complete");
		const legacy = await create("legacy", manifest);
		await execute({
			kind: "append",
			id: complete.id,
			key: "batch",
			...appendExternal.parse(batch),
		});
		for (const run of [partial, complete, legacy]) {
			const mode = run === complete ? "complete" : "partial";
			expect(
				await execute({ kind: "seal", id: run.id, mode, key: run.id }),
			).toMatchObject({ run: { state: `sealed_${mode}` } });
		}
		expect(await execute({ kind: "detail", id: upload.id })).toEqual(upload);
		const ids = [upload.id, partial.id, complete.id, legacy.id];
		const originalRows = () =>
			Promise.all(
				["runs", "cells", "batches", "attempts", "seals"].map(
					async (table) =>
						(
							await db.query(
								`SELECT xmin::text, to_jsonb(e) AS evidence FROM external_evaluation_${table} e
			 WHERE organization_id=$1 AND project_id=$2 AND ${table === "runs" ? "id" : "run_id"}=ANY($3::uuid[]) ORDER BY to_jsonb(e)`,
								[organization, project, ids],
							)
						).rows,
				),
			);
		const before = await originalRows();
		expect(before.map((rows) => rows.length)).toEqual([4, 4, 1, 1, 3]);
		await db.query(
			`INSERT INTO external_export_page_audit_events(organization_id,project_id,actor_id,run_id)
			 VALUES ($1,$2,$3,$4)`,
			[organization, project, actorId, complete.id],
		);
		const audit = async () =>
			(
				await db.query(
					"SELECT xmin::text, * FROM external_export_page_audit_events",
				)
			).rows;
		const auditBefore = await audit();
		expect(auditBefore).toHaveLength(1);
		await priorLedger(postgresUrl, 90068, landed.length);
		const prior = await ledger();
		expect(prior.slice(0, -1)).toEqual(landed);
		expect(prior.at(-1).name).toBe("90068_external_evaluation_history");
		expect(await historyIndex()).toBe("external_evaluation_history");
		expect(await originalRows()).toEqual(before);
		expect(await audit()).toEqual(auditBefore);
		expect(
			(
				await db.query(
					"SELECT to_regclass('external_evaluation_revision_keys') AS keys",
				)
			).rows[0].keys,
		).toBeNull();
		console.info(
			"revision.upgrade",
			prior.at(-1).name,
			"preexisting evidence",
			before.map((rows) => rows.length),
		);

		// The older writer holds RowExclusive on the parent. Observe the migration
		// queued behind it, then the real application insert queued behind migration.
		const early = await db.connect();
		const earlyId = randomUUID();
		let migration: Promise<number> | undefined;
		let queued: ReturnType<typeof create> | undefined;
		try {
			await early.query("BEGIN");
			const result = await early.query(
				`INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
			 VALUES ($1,$2,$3,$4,'early',$5,1) RETURNING pg_backend_pid() AS pid`,
				[earlyId, organization, other, actorId, declared],
			);
			await early.query(
				"INSERT INTO external_evaluation_cells VALUES ($1,$2,$3,1,'control','case-1',0)",
				[organization, other, earlyId],
			);
			migration = migrateFixture(postgresUrl);
			const migrator = await waitForRunLock(
				db,
				"ShareRowExclusiveLock",
				result.rows[0].pid,
			);
			queued = create("queued");
			await waitForRunLock(db, "RowExclusiveLock", migrator);
			await early.query("COMMIT");
		} finally {
			await early.query("ROLLBACK");
			early.release();
			await Promise.allSettled([migration, queued]);
		}
		expect(await migration).toBe(0);
		const late = await queued;
		const applied = await ledger();
		expect(applied.slice(0, -1)).toEqual(prior);
		expect(applied.at(-1).name).toBe(
			"90069_external_evaluation_revision_status",
		);
		const keys = async () =>
			(
				await db.query(
					"SELECT xmin::text, * FROM external_evaluation_revision_keys ORDER BY run_id,arm",
				)
			).rows;
		const projected = await keys();
		expect(projected).toHaveLength(10);
		for (const id of [upload.id, partial.id, complete.id, earlyId, late.id]) {
			const scope = id === earlyId ? other : project;
			const parent = (
				await db.query(
					"SELECT created_at FROM external_evaluation_runs WHERE organization_id=$1 AND project_id=$2 AND id=$3",
					[organization, scope, id],
				)
			).rows[0];
			expect(projected.filter((k) => k.run_id === id)).toMatchObject(
				declared.arms.map((arm) => ({
					organization_id: organization,
					project_id: scope,
					run_id: id,
					created_at: parent.created_at,
					suite: declaration.suite,
					scenario: declaration.scenario,
					...arm,
				})),
			);
		}
		expect(await migrateFixture(postgresUrl)).toBe(0);
		expect(await ledger()).toEqual(applied);
		expect(await audit()).toEqual(auditBefore);
		expect(await historyIndex()).toBe("external_evaluation_history");
		expect(await keys()).toEqual(projected);
		expect(await originalRows()).toEqual(before);
		const added = await create("after");
		expect((await keys()).filter((k) => k.run_id === added.id)).toHaveLength(2);
		expect((await keys()).filter((k) => k.run_id === legacy.id)).toHaveLength(
			0,
		);
		await assertRevisionStorage(db);
		console.info(
			"revision.upgrade",
			applied.at(-1).name,
			"before replay",
			projected.length,
			"after insert",
			(await keys()).length,
		);
	} finally {
		await db.end();
		await dropPg(name, oid);
	}
}, 60000);

async function waitForLocks(n: number) {
	// The readers/writers can occupy the whole application pool.
	for (let i = 0; i < 150; i++) {
		const waits = await authenticationPool().query(
			"SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
		);
		if (waits.rows[0].n >= n) return;
		await Bun.sleep(15);
	}
	throw new Error("Missing evidence lock waiter");
}

test("external seal and append serialize on the run in either order", async () => {
	for (const sealFirst of [true, false]) {
		const {
			run: { id },
		} = await ok(await request("", { ...input, cells: [cell] }), 201);
		const blocker = await pool.connect();
		try {
			await blocker.query("BEGIN");
			await blocker.query(
				"SELECT id FROM external_evaluation_runs WHERE id=$1 FOR UPDATE",
				[id],
			);
			const append = () => request(`/${id}/attempts/batch`, batch);
			const seal = () =>
				request(`/${id}/seal`, { mode: sealFirst ? "partial" : "complete" });
			const first = sealFirst ? seal() : append();
			await waitForLocks(1);
			const second = sealFirst ? append() : seal();
			await waitForLocks(2);
			await blocker.query("COMMIT");
			expect([(await first).status, (await second).status]).toEqual(
				sealFirst ? [200, 409] : [201, 200],
			);
			expect((await ok(await request(`/${id}`))).coverage.observed).toBe(
				sealFirst ? 0 : 1,
			);
		} finally {
			await blocker.query("ROLLBACK");
			blocker.release();
		}
	}
}, 15000);

test("external reads and writes reauthorize after waiting for revocation and archive", async () => {
	const query = selection(
		await sealed(input, [measured, { ...measured, ...nextCell }]),
	);
	const first = {
		...historyQuery(
			await sealed({ ...input, manifest: declared }, [], "partial"),
		),
		limit: 1,
	};
	const cursor = (await ok(await history(first))).next_cursor;
	expect(cursor).toBeString();
	const next = { ...first, cursor };
	const key = randomUUID();
	const {
		run: { id },
	} = await ok(await request("", input, key), 201);
	const second = await ok(
		await request("", input, key, project, adminAuth),
		201,
	);
	expect(second.run.reported_by_actor_id).not.toBe(writer);
	expect(second.run.id).not.toBe(id);
	const append = () => request(`/${id}/attempts/batch`, batch);
	for (const revoke of [true, false]) {
		const blocker = await authenticationPool().connect();
		try {
			await blocker.query("BEGIN");
			if (revoke)
				await blocker.query(
					"DELETE FROM organization_actor_roles WHERE organization_id=$1 AND actor_id=$2",
					[organization, writer],
				);
			else
				await blocker.query(
					"UPDATE projects SET status='archived',archived_at=now(),archived_by='admin' WHERE id=$1",
					[project],
				);
			const waiting = [
				request(`/${id}`),
				append(),
				compare(query),
				history(next),
				status(),
			];
			await waitForLocks(waiting.length);
			await blocker.query("COMMIT");
			for (const pending of waiting) expect((await pending).status).toBe(404);
			expect((await compare(query)).status).toBe(404);
			expect((await history(next)).status).toBe(404);
			expect((await status()).status).toBe(404);
			expect((await request("", input, key)).status).toBe(404);
			expect((await request(`/${id}/trials`)).status).toBe(404);
			expect((await request(`/${id}/seal`, { mode: "partial" })).status).toBe(
				404,
			);
		} finally {
			await blocker.query("ROLLBACK");
			blocker.release();
		}
		if (revoke) {
			await pool.query(
				"INSERT INTO organization_actor_roles(organization_id,actor_id,role) VALUES($1,$2,'read_only')",
				[organization, writer],
			);
			expect((await request(`/${id}`)).status).toBe(200);
			expect((await ok(await compare(query))).project_id).toBe(project);
			expect((await ok(await history(next))).project_id).toBe(project);
			expect((await ok(await status())).project_id).toBe(project);
			expect((await request("/revision-status/", revision)).status).toBe(404);
			expect((await request("", input)).status).toBe(404);
			expect((await request(`/${id}/seal`, { mode: "partial" })).status).toBe(
				404,
			);
			expect((await append()).status).toBe(404);
			await pool.query(
				"UPDATE organization_actor_roles SET role='user' WHERE organization_id=$1 AND actor_id=$2",
				[organization, writer],
			);
		} else
			expect(
				(
					await app.request(`/v1/projects/${project}/restore`, {
						method: "POST",
						headers: { authorization: adminAuth! },
					})
				).status,
			).toBe(200);
		expect((await ok(await request(`/${id}`))).coverage).toEqual(coverage);
		expect((await compare(query)).status).toBe(200);
		expect((await status()).status).toBe(200);
	}
}, 15000);

test("external limits accept a full plan and full batch without unbounded reads", async () => {
	const cells = Array.from({ length: 10000 }, (_, trial_index) => ({
		...cell,
		trial_index,
	}));
	const body = JSON.stringify({ manifest, cells });
	expect(body.length).toBeLessThan(1048576);
	const {
		run: { id },
	} = await ok(await request("", body.padEnd(1048576)), 201);
	const res = await ok(
		await request(`/${id}/attempts/batch`, {
			attempts: cells.slice(0, 100).map((c) => ({ ...measured, ...c })),
		}),
		201,
	);
	expect(res.attempt_ids).toHaveLength(100);
	expect(res.run.coverage).toMatchObject({
		planned: 10000,
		eligible: 100,
		missing: 9900,
	});
	const page = await ok(await request(`/${id}/trials`));
	expect(page.items).toHaveLength(20);
	expect(page.next_cursor.length).toBeLessThanOrEqual(320);
	expect(
		(
			await request(
				`/${id}/trials`,
				undefined,
				randomUUID(),
				project,
				writerAuth,
				"&limit=21",
			)
		).status,
	).toBe(400);
}, 30000);

function selection(run_id: string) {
	return {
		version: "comparison.v1",
		baseline: { run_id, arm: "control" },
		candidates: [{ run_id, arm: "variant" }],
		metric: "exact",
		view: "summary",
	};
}

function overviewSelection(run_id: string) {
	return {
		version: "comparison.v1",
		view: "overview",
		baseline: { run_id, arm: "control" },
		candidates: [{ run_id, arm: "variant" }],
	};
}

function compare(
	body: unknown,
	scope = String(project),
	auth = writerAuth!,
	headers = {},
) {
	return app.request(`${root}/compare?project_id=${scope}`, {
		method: "POST",
		headers: {
			authorization: auth,
			"content-type": "application/json",
			...headers,
		},
		body: JSON.stringify(body),
	});
}

async function sealed(
	plan: unknown,
	attempts: unknown[],
	mode = "complete",
	scope = String(project),
) {
	const {
		run: { id },
	} = await ok(await request("", plan, randomUUID(), scope), 201);
	if (attempts.length)
		await ok(
			await request(`/${id}/attempts/batch`, { attempts }, randomUUID(), scope),
			201,
		);
	await ok(await request(`/${id}/seal`, { mode }, randomUUID(), scope));
	return String(id);
}

test("external comparison reads authorized sealed arms without inferring legacy semantics", async () => {
	const id = await sealed(input, [measured, { ...measured, ...nextCell }]);
	const result = await ok(await compare(selection(id)));
	expect(result).toMatchObject({
		project_id: project,
		version: "comparison.v1",
		metric: "exact",
		baseline: {
			run_id: id,
			arm: "control",
			build: "b1",
			summary: { coverage: { planned: 1, eligible: 1 }, rate: 0 },
		},
		candidates: [
			{
				run_id: id,
				arm: "variant",
				build: "b2",
				comparison: {
					compatibility: "undeclared",
					reasons: ["missing_declaration"],
					delta: null,
					changes: null,
					can_show_headline: false,
				},
			},
		],
	});
});

test("external comparison distinguishes equal counts from matched planned coordinates", async () => {
	const shifted = { ...nextCell, trial_index: 1 };
	const id = await sealed({ manifest, cells: [cell, shifted] }, [
		measured,
		{ ...measured, ...shifted },
	]);
	const result = await ok(await compare(selection(id)));
	expect(result.candidates[0].comparison).toMatchObject({
		compatibility: "incompatible",
		shared: 0,
		baseline_only: 1,
		candidate_only: 1,
		paired: 0,
		delta: null,
	});
	expect(result.candidates[0].comparison.reasons).toContain("matrix");
});

const declaration = {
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
};
const declared = { ...manifest, comparison: declaration };

test("external comparison overview batches latest scores and matches each single-metric summary without writes", async () => {
	const { run } = await ok(
		await request("", { ...input, manifest: declared }),
		201,
	);
	const id = String(run.id);
	await ok(
		await request(`/${id}/attempts/batch`, {
			attempts: [
				measured,
				{
					...measured,
					...nextCell,
					attempt_index: 2,
					scores: [
						{ ...measured.scores[0], value: true },
						{ ...measured.scores[1], value: 5 },
						{ ...measured.scores[2], value: "b" },
					],
					trace: { trace_id: "ef".repeat(16) },
				},
			],
		}),
		201,
	);
	await ok(
		await request(`/${id}/attempts/batch`, {
			attempts: [{ ...measured, ...nextCell }],
		}),
		201,
	);
	await ok(await request(`/${id}/seal`, { mode: "complete" }));
	const query = overviewSelection(id);
	const expected = [];
	for (const definition of declared.definitions) {
		const single = await ok(
			await compare({ ...selection(id), metric: definition.name }),
		);
		const [candidate] = single.candidates;
		expected.push({
			metric: definition.name,
			baseline: single.baseline.summary,
			candidate: candidate.summary,
			baseline_unit: definition.unit ?? null,
			candidate_unit: definition.unit ?? null,
			comparison: candidate.comparison,
		});
	}
	const postgres = spyOn(Client.prototype, "query");
	const clickhouse = spyOn(ch(), "query");
	try {
		const res = await compare(query);
		expect((await res.clone().arrayBuffer()).byteLength).toBeLessThanOrEqual(
			256 * 1024,
		);
		const overview = await ok(res);
		expect(overview).toEqual({
			project_id: project,
			source: "client_reported",
			version: "comparison.v1",
			view: "overview",
			baseline: { ...query.baseline, build: "b1", state: "sealed_complete" },
			candidate: {
				...query.candidates[0],
				build: "b2",
				state: "sealed_complete",
			},
			metrics: expected,
		});
		expect(overview.metrics).toMatchObject([
			{
				baseline: { rate: 0 },
				candidate: { rate: 1 },
				comparison: { delta: 100, paired: 1, changes: { improved: 1 } },
			},
			{
				baseline: { median: 0 },
				candidate: { median: 5 },
				comparison: { delta: 5, paired: 1, changes: { regressed: 1 } },
			},
			{
				candidate: { frequencies: [{ value: "b", count: 1 }] },
				comparison: { delta: null, paired: 1, reasons: ["unordered"] },
			},
		]);
		expect(clickhouse).not.toHaveBeenCalled();
		const reads: string[] = [];
		for (const [sql] of postgres.mock.calls) {
			if (typeof sql !== "string") continue;
			expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/i);
			if (sql.includes("external_evaluation_")) reads.push(sql);
		}
		expect(reads.length).toBeLessThanOrEqual(3);
		expect(
			reads.filter((sql) => sql.includes("external_evaluation_attempts"))
				.length,
		).toBeLessThanOrEqual(2);
	} finally {
		postgres.mockRestore();
		clickhouse.mockRestore();
	}
});

test("external comparison overview retains baseline legacy definitions when a candidate metric is missing", async () => {
	const baseline = await sealed(input, [
		measured,
		{ ...measured, ...nextCell },
	]);
	const candidate = await sealed(
		{
			...input,
			manifest: {
				...manifest,
				definitions: [{ name: "exact", type: "boolean" }],
			},
		},
		[
			{ ...measured, scores: [measured.scores[0]] },
			{ ...measured, ...nextCell, scores: [measured.scores[0]] },
		],
		"complete",
	);
	const candidates = [{ run_id: candidate, arm: "variant" }];
	const query = { ...overviewSelection(baseline), candidates };
	const result = await ok(await compare(query));
	expect(result.metrics.map((row: { metric: string }) => row.metric)).toEqual([
		"exact",
		"latency",
		"class",
	]);
	const single = await ok(
		await compare({ ...selection(baseline), candidates, metric: "latency" }),
	);
	expect(result.metrics[1]).toEqual({
		metric: "latency",
		baseline: single.baseline.summary,
		candidate: single.candidates[0].summary,
		baseline_unit: "ms",
		candidate_unit: null,
		comparison: single.candidates[0].comparison,
	});
	expect(result.metrics[1]).toMatchObject({
		candidate: { denominator: 0, omitted: 1 },
		comparison: {
			compatibility: "incompatible",
			paired: 0,
			delta: null,
			changes: null,
		},
	});
	expect(result.metrics[1].comparison.reasons).toContain("missing_metric");
	expect(result.metrics[0].comparison.reasons).toContain("missing_declaration");
});

test("external comparison overview validates one distinct candidate and resolves both arms in the active Project", async () => {
	const id = await sealed(input, [], "partial");
	const foreign = await sealed(input, [], "partial", other);
	const { run: pending } = await ok(await request("", input), 201);
	const query = overviewSelection(id);
	expect((await ok(await compare(query))).baseline.state).toBe(
		"sealed_partial",
	);
	for (const fields of [
		{ metric: "exact" },
		{ candidates: [] },
		{ candidates: [...query.candidates, { run_id: foreign, arm: "variant" }] },
		{ candidates: [{ ...query.baseline, run_id: id.toUpperCase() }] },
	])
		expect((await compare({ ...query, ...fields })).status).toBe(400);
	expect((await compare(query, other)).status).toBe(404);
	const foreignArm = { run_id: foreign, arm: "variant" };
	const pendingArm = { run_id: String(pending.id), arm: "control" };
	expect((await compare({ ...query, baseline: pendingArm })).status).toBe(409);
	const refused = await compare({
		...query,
		baseline: pendingArm,
		candidates: [foreignArm],
	});
	expect(refused.status).toBe(404);
	expect(await refused.json()).toEqual({
		code: "NOT_FOUND",
		message: "Evidence unavailable",
	});
	expect((await compare(query, project, "")).status).toBe(401);
});

const selector = {
	suite: declaration.suite,
	scenario: declaration.scenario,
	arm: "variant",
	build: "b2",
};
const revision = { version: "revision-status.v1", ...selector };
function status(
	body: unknown = revision,
	scope = String(project),
	auth = writerAuth!,
	headers = {},
) {
	return app.request(`${root}/revision-status?project_id=${scope}`, {
		method: "POST",
		headers: {
			authorization: auth,
			"content-type": "application/json",
			...headers,
		},
		body: JSON.stringify(body),
	});
}

async function verifiedUpload() {
	const { run } = await ok(
		await request("", { ...input, manifest: declared }),
		201,
	);
	expect(await ok(await request(`/${run.id}`))).toEqual(run);
	expect(run.manifest).toEqual(declared);
	console.info("revision.fixture", "created and read declared upload", run.id);
	return run;
}

test("external revision status returns the exact declared upload", async () => {
	const run = await verifiedUpload();
	expect(await ok(await status(revision, project.toUpperCase()))).toEqual({
		version: revision.version,
		project_id: project,
		source: "client_reported",
		selector,
		status: "uploading",
		run: {
			run_id: run.id,
			created_at: run.created_at,
			sealed_at: null,
			arm_planned: true,
		},
	});
});

test("external revision status derives scoped immutable arm keys on insert", async () => {
	const run = await verifiedUpload();
	const keys = await pool.query(
		`SELECT * FROM external_evaluation_revision_keys
	 WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 ORDER BY arm`,
		[organization, project, run.id],
	);
	expect(keys.rows).toEqual(
		declared.arms.map((arm) => ({
			organization_id: organization,
			project_id: project,
			run_id: run.id,
			created_at: new Date(run.created_at),
			suite: declaration.suite,
			scenario: declaration.scenario,
			...arm,
		})),
	);
});

test("external revision status matches only one exact declared arm and never infers a build", async () => {
	const query = {
		...revision,
		suite: "Only",
		scenario: "Exact",
		build: "Build5",
	};
	const comparison = {
		...declaration,
		suite: query.suite,
		scenario: query.scenario,
	};
	const arms = [
		{ arm: "control", build: "Build4" },
		{ arm: "variant", build: query.build },
	];
	const exact = { ...manifest, arms, comparison };
	const upload = async (m: object, scope: string = project) =>
		(
			await ok(
				await request("", { ...input, manifest: m }, randomUUID(), scope),
				201,
			)
		).run;
	await upload({ ...manifest, arms });
	await upload({ ...exact, comparison: { ...comparison, suite: "Other" } });
	await upload({ ...exact, comparison: { ...comparison, scenario: "Other" } });
	await upload({
		...exact,
		arms: [
			{ arm: "control", build: query.build },
			{ arm: "variant", build: "Build4" },
		],
	});
	const sibling = await upload(exact, other);
	const read = async (body: typeof revision) => ok(await status(body));
	const { version, ...labels } = query;
	expect(await read(query)).toEqual({
		version,
		project_id: project,
		source: "client_reported",
		selector: labels,
		status: "no_match",
		run: null,
	});
	expect((await ok(await status(query, other))).run.run_id).toBe(sibling.id);
	const run = await upload(exact);
	expect((await read(query)).run.run_id).toBe(run.id);
	for (const change of [
		{ suite: "only" },
		{ scenario: "exact" },
		{ arm: "Variant" },
		{ build: "build5" },
		...[
			"never",
			manifest.revision,
			manifest.runner,
			manifest.scorer,
			comparison.runner_revision,
			comparison.scorer_revision,
			comparison.corpus_revision,
		].map((build) => ({ build })),
	])
		expect(await read({ ...query, ...change })).toMatchObject({
			status: "no_match",
			run: null,
		});
});

test("external revision status follows fresh retries and seals without claiming an unplanned arm", async () => {
	const doc = await ok(
		await app.request("/openapi.json", {
			headers: { authorization: writerAuth! },
		}),
	);
	const op = doc.paths[`${root}/revision-status`].post;
	expect(op.security).toEqual([
		{ sessionCookie: [], csrfHeader: [] },
		{ basicAuth: [] },
	]);
	const validate = new Ajv2020({
		strict: false,
		validateFormats: false,
	}).compile({
		...op.responses[200].content["application/json"].schema,
		components: doc.components,
	});
	const query = { ...revision, suite: "Retried" };
	const { version, ...labels } = query;
	const check = async (
		run: Record<string, string> | null,
		arm_planned = false,
	) => {
		const result = await ok(await status(query));
		expect(result).toEqual({
			version,
			project_id: project,
			source: "client_reported",
			selector: labels,
			status: run?.state ?? "no_match",
			run: run
				? {
						run_id: run.id,
						created_at: run.created_at,
						sealed_at: run.sealed_at,
						arm_planned,
					}
				: null,
		});
		expect(validate(result)).toBe(true);
		expect(validate({ ...result, attempts: [] })).toBe(false);
	};
	await check(null);
	const plan = {
		manifest: {
			...declared,
			comparison: { ...declaration, suite: query.suite },
		},
		cells: [nextCell],
	};
	const key = randomUUID();
	const { run: first } = await ok(await request("", plan, key), 201);
	await check(first, true);
	await ok(
		await request(`/${first.id}/attempts/batch`, {
			attempts: [
				{ ...nextCell, attempt_index: 0, outcome: "failed", scores: [] },
			],
		}),
		201,
	);
	const seal = async (id: string, mode: string) =>
		(await ok(await request(`/${id}/seal`, { mode }))).run;
	const complete = await seal(first.id, "complete");
	await check(complete, true);
	const { run: retry } = await ok(await request("", plan), 201);
	expect(retry.id).not.toBe(first.id);
	await check(retry, true);
	expect(await ok(await request("", plan, key))).toEqual({
		replayed: true,
		run: complete,
	});
	await check(retry, true);
	await check(await seal(retry.id, "partial"), true);
	const { run: empty } = await ok(
		await request("", { ...plan, cells: [cell] }),
		201,
	);
	await check(empty);
	await ok(await request(`/${empty.id}/attempts/batch`, batch), 201);
	await check(await seal(empty.id, "complete"));
	for (const table of [
		"evaluation_runs",
		"evaluation_gate_approvals",
		"experiments",
	]) {
		expect(
			(await pool.query(`SELECT FROM ${table} WHERE project_id=$1`, [project]))
				.rowCount,
		).toBe(0);
	}
}, 15000);

test("external revision status orders by creation and UUID despite reversed seals", async () => {
	const query = { ...revision, suite: "Tied" };
	const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
	const params = [organization, project, writer, ids];
	await pool.query(
		`INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned,created_at)
	 SELECT id,$1,$2,$3,id::text,$5,1,'2026-01-01'::timestamptz + CASE WHEN i=3 THEN interval '0' ELSE interval '1 day' END
	 FROM unnest($4::uuid[]) WITH ORDINALITY AS r(id,i)`,
		[
			...params,
			{ ...declared, comparison: { ...declaration, suite: query.suite } },
		],
	);
	await pool.query(
		`INSERT INTO external_evaluation_cells SELECT $1,$2,id,1,'variant','case-1',0 FROM unnest($3::uuid[]) id`,
		[organization, project, ids],
	);
	await pool.query(
		`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode,sealed_at)
	 SELECT $1,$2,id,$3,id::text,'partial','2026-01-03'::timestamptz + CASE WHEN i=2 THEN interval '0' ELSE i*interval '1 day' END
	 FROM unnest($4::uuid[]) WITH ORDINALITY AS r(id,i)`,
		params,
	);
	expect(await ok(await status(query))).toMatchObject({
		status: "sealed_partial",
		run: { run_id: ids[1], arm_planned: true },
	});
});

test("external revision status rejects invalid scope, bearer admission, write keys and nonselectors", async () => {
	const { credential, secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: project,
		created_by_actor_id: writer,
		name: "status",
	});
	for (const auth of ["", `Bearer ${secret}`])
		expect((await status(revision, project, auth)).status).toBe(401);
	expect(
		(
			await pool.query(
				"SELECT last_used_at FROM project_otlp_credentials WHERE organization_id=$1 AND project_id=$2 AND id=$3",
				[organization, project, credential.id],
			)
		).rows,
	).toEqual([{ last_used_at: null }]);
	expect(
		(
			await status(revision, project, writerAuth, {
				origin: "https://unrelated.invalid",
			})
		).status,
	).toBe(403);
	for (const headers of [
		{ "idempotency-key": "fresh" },
		{ "x-glasshouse-project-id": other },
		{ "x-glasshouse-project-id": `${project},${project}` },
		{ "content-type": "text/plain" },
	])
		expect((await status(revision, project, writerAuth, headers)).status).toBe(
			400,
		);
	expect(
		(
			await status(revision, project, writerAuth, {
				"x-glasshouse-project-id": project.toUpperCase(),
			})
		).status,
	).toBe(200);
	for (const scope of [
		"",
		"invalid",
		`${project}&project_id=${project}`,
		`${project}&limit=1`,
		`${project}&build=b2`,
	])
		expect((await status(revision, scope)).status).toBe(400);
	expect((await status(revision, randomUUID())).status).toBe(404);
	for (const fields of [
		{ version: "revision-status.v2" },
		{ suite: undefined },
		{ scenario: "" },
		{ arm: null },
		{ build: "not a label" },
		{ build: undefined },
		{ baseline: project },
		{ metric: "exact" },
		{ cursor: "x" },
		{ project_id: project },
		{ key: "key" },
		{ revision: "latest" },
	])
		expect((await status({ ...revision, ...fields })).status).toBe(400);
	expect(
		(await status({ ...revision, padding: "x".repeat(1048576) })).status,
	).toBe(413);
});

test("external revision status rolls back a cancelled lookup once and releases the Project", async () => {
	const run = await verifiedUpload();
	const blocker = await pool.connect();
	try {
		await blocker.query("BEGIN");
		await blocker.query(
			"LOCK TABLE external_evaluation_revision_keys IN ACCESS EXCLUSIVE MODE",
		);
		const postgres = spyOn(Client.prototype, "query");
		try {
			const res = await status();
			expect(await ok(res, 503)).toEqual({
				status: "indeterminate",
				retryable: true,
			});
			const calls = postgres.mock.calls.map(([sql]) => String(sql));
			const lookups = calls.filter((sql) =>
				sql.includes("external_evaluation_revision_keys"),
			);
			expect(lookups).toHaveLength(1);
			const index = calls.indexOf(lookups[0]!);
			expect(calls[index - 1]).toMatch(/SET LOCAL statement_timeout/);
			expect(calls[index + 1]).toBe("ROLLBACK");
			await expect(
				postgres.mock.results[index]!.value as Promise<unknown>,
			).rejects.toMatchObject({ code: "57014" });
			console.info(
				"revision.deadline",
				calls[index - 1],
				"57014 rollback, no replay",
			);
		} finally {
			postgres.mockRestore();
		}
		expect(pool.totalCount - pool.idleCount).toBe(1);
		expect(
			(
				await blocker.query(
					"SELECT id FROM projects WHERE organization_id=$1 AND id=$2 FOR UPDATE NOWAIT",
					[organization, project],
				)
			).rowCount,
		).toBe(1);
	} finally {
		await blocker.query("ROLLBACK");
		blocker.release();
	}
	expect((await ok(await status())).run.run_id).toBe(run.id);
});

function historyQuery(run_id: string) {
	return {
		version: "history.v1",
		baseline: { run_id, arm: "control" },
		candidate_arm: "variant",
		metric: "exact",
	};
}

function history(
	body: unknown,
	scope = String(project),
	auth = writerAuth!,
	headers = {},
) {
	return app.request(`${root}/history?project_id=${scope}`, {
		method: "POST",
		headers: {
			authorization: auth,
			"content-type": "application/json",
			...headers,
		},
		body: JSON.stringify(body),
	});
}

test("external history reads another arm of the baseline seal without changing comparison", async () => {
	const plan = {
		...input,
		manifest: {
			...declared,
			arms: declared.arms.map((a) => ({ ...a, build: "Same" })),
		},
	};
	const id = await sealed(plan, [measured, { ...measured, ...nextCell }]);
	const run = await ok(await request(`/${id}`));
	expect(run.state).toBe("sealed_complete");
	const before = await ok(await compare(selection(id)));
	expect(before.candidates[0].comparison).toMatchObject({
		compatibility: "incompatible",
		reasons: ["same_build"],
		delta: null,
	});
	const query = { ...historyQuery(id), limit: 1 };
	const page = await ok(await history(query));
	expect(page).toMatchObject({
		version: "history.v1",
		project_id: project,
		source: "client_reported",
		selector: {
			suite: declaration.suite,
			scenario: declaration.scenario,
			candidate_arm: "variant",
			build: null,
			limit: 1,
		},
		metric: { ...declaration.metrics[0], type: "boolean", unit: null },
		baseline: { ...query.baseline, sealed_at: run.sealed_at },
		scanned_seals: 1,
		points: [
			{
				run_id: id,
				arm: "variant",
				build: "Same",
				compatibility: "compatible",
				reasons: [],
				denominator: 1,
				summary: { rate: 0, true_count: 0 },
			},
		],
	});
	expect(
		(await ok(await history({ ...query, candidate_arm: "control" }))).points,
	).toEqual([]);
	const repeat = await sealed(plan, [measured, { ...measured, ...nextCell }]);
	const repeats = await ok(await history({ ...query, limit: 2 }));
	expect(repeats.points).toMatchObject([
		{ run_id: repeat, build: "Same", compatibility: "compatible" },
		{ run_id: id, build: "Same", compatibility: "compatible" },
	]);
	const pair = {
		...selection(id),
		candidates: [{ run_id: repeat, arm: "variant" }],
	};
	expect(
		(await ok(await compare(pair))).candidates[0].comparison,
	).toMatchObject({
		compatibility: "incompatible",
		reasons: ["same_build"],
		delta: null,
	});
	expect(await ok(await compare(selection(id)))).toEqual(before);
});

test("external comparison requires current authority for the entire selection and a terminal seal", async () => {
	const body = { manifest: declared, cells: input.cells };
	const attempts = [measured, { ...measured, ...nextCell }];
	const id = await sealed(body, attempts);
	const foreign = await sealed(body, attempts, "complete", other);
	const { run: pending } = await ok(await request("", body), 201);
	const query = selection(id);
	const { secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: project,
		created_by_actor_id: writer,
		name: "comparison",
	});
	for (const auth of ["", `Bearer ${secret}`])
		expect((await compare(query, project, auth)).status).toBe(401);
	expect(
		(
			await compare(query, project, writerAuth, {
				origin: "https://unrelated.invalid",
			})
		).status,
	).toBe(403);
	expect(
		(
			await compare(query, project, writerAuth, {
				"x-glasshouse-project-id": other,
			})
		).status,
	).toBe(400);
	expect(
		(await compare(query, `${project}&project_id=${project}`)).status,
	).toBe(400);
	expect((await compare(query, other)).status).toBe(404);
	expect((await compare(selection(pending.id))).status).toBe(409);
	for (const side of [
		{ run_id: foreign, arm: "variant" },
		{ run_id: randomUUID(), arm: "variant" },
		{ run_id: id, arm: "other" },
	]) {
		const res = await compare({
			...query,
			candidates: [
				...query.candidates,
				{ run_id: pending.id, arm: "control" },
				side,
			],
		});
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({
			code: "NOT_FOUND",
			message: "Evidence unavailable",
		});
	}
	for (const change of [
		{ candidates: [] },
		{ candidates: [query.baseline] },
		{ candidates: [...query.candidates, ...query.candidates] },
		{
			candidates: Array.from({ length: 5 }, () => ({
				run_id: randomUUID(),
				arm: "variant",
			})),
		},
		{ metric: "unknown" },
		{ view: "items", limit: 0 },
		{ view: "categories", limit: 21 },
		{ view: "anything" },
		{ force: true },
		{ version: "comparison.v2" },
	])
		expect((await compare({ ...query, ...change })).status).toBe(400);
	await ok(await request(`/${pending.id}/seal`, { mode: "partial" }));
	expect(
		(await ok(await compare(selection(pending.id)))).baseline.summary.coverage
			.missing,
	).toBe(1);
});

test("external comparison keeps cookie CSRF and organization boundaries on read-only POST", async () => {
	const scope = randomUUID();
	await pool.query(
		`WITH o AS (INSERT INTO organizations(id,name,slug,default_project_id) VALUES ($1,'Local',$1::uuid::text,$2) RETURNING id)
 INSERT INTO projects(id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM o`,
		[localOrganization, scope],
	);
	const account = { username: "Local.Admin", password: randomUUID() };
	const token = randomBytes(32).toString("base64url");
	await provisionLocalBootstrap(pool, localOrganization, token);
	await new LocalCredentialStore(pool, localOrganization).bootstrap({
		...account,
		token,
	});
	const loginCookie = async () => {
		const login = await app.request("/v1/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(account),
		});
		expect(login.status).toBe(200);
		return login.headers.get("set-cookie")!.split(";", 1)[0]!;
	};
	const cookie = await loginCookie();
	const session = await ok(
		await app.request("/v1/auth/session", { headers: { cookie } }),
	);
	const headers = {
		cookie,
		"x-glasshouse-csrf": session.csrf_token,
		"content-type": "application/json",
	};
	const write = (path: string, body: unknown) =>
		app.request(`${root}${path}?project_id=${scope}`, {
			method: "POST",
			headers: { ...headers, "idempotency-key": randomUUID() },
			body: JSON.stringify(body),
		});
	const { run } = await ok(
		await write("", { ...input, manifest: declared }),
		201,
	);
	await ok(await write(`/${run.id}/seal`, { mode: "partial" }));
	expect((await status(revision, scope, writerAuth, { cookie })).status).toBe(
		403,
	);
	expect(
		await ok(await status(revision, scope, writerAuth, headers)),
	).toMatchObject({
		project_id: scope,
		status: "sealed_partial",
		run: { run_id: run.id },
	});
	expect((await status(revision, scope)).status).toBe(404);
	expect((await status(revision, project, writerAuth, headers)).status).toBe(
		404,
	);
	const series = historyQuery(run.id);
	expect((await history(series, scope, writerAuth, { cookie })).status).toBe(
		403,
	);
	expect(
		(await ok(await history(series, scope, writerAuth, headers))).project_id,
	).toBe(scope);
	expect((await history(series, scope)).status).toBe(404);
	expect((await history(series, project, writerAuth, headers)).status).toBe(
		404,
	);
	const query = selection(run.id);
	expect((await compare(query, scope, writerAuth, { cookie })).status).toBe(
		403,
	);
	expect(
		(await ok(await compare(query, scope, writerAuth, headers))).project_id,
	).toBe(scope);
	expect((await compare(query, scope)).status).toBe(404);
	const overview = overviewSelection(run.id);
	expect((await compare(overview, scope, writerAuth, { cookie })).status).toBe(
		403,
	);
	expect(
		(await ok(await compare(overview, scope, writerAuth, headers))).project_id,
	).toBe(scope);
	expect((await compare(overview, scope)).status).toBe(404);
	const local = selection(await sealed(input, [], "partial"));
	expect(
		(
			await compare({
				...local,
				candidates: [...local.candidates, ...query.candidates],
			})
		).status,
	).toBe(404);
	expect((await compare(local, project, writerAuth, headers)).status).toBe(404);
	const page = await download(run.id, { project_id: scope }, { cookie });
	expect(page.status).toBe(200);
	const cursor = page.headers.get("x-glasshouse-next-cursor")!;
	expect(cursor).toBeTruthy();
	await refused(await download(local.baseline.run_id, {}, { cookie }), 404);
	await refused(
		await download(run.id, { project_id: scope }, { cookie }, "POST"),
		403,
	);
	expect(
		(await app.request("/v1/auth/logout", { method: "POST", headers })).status,
	).toBe(200);
	expect((await compare(query, scope, writerAuth, headers)).status).toBe(401);
	expect((await history(series, scope, writerAuth, headers)).status).toBe(401);
	expect((await status(revision, project, writerAuth, headers)).status).toBe(
		401,
	);
	await refused(
		await download(run.id, { project_id: scope, cursor }, { cookie }),
		401,
	);
	await refused(await download(local.baseline.run_id, {}, { cookie }), 401);

	// Authentication can still see the old session while a revocation is pending.
	const second = await loginCookie();
	const blocker = await pool.connect();
	try {
		await blocker.query("BEGIN");
		const revocation = await blocker.query(
			"UPDATE local_sessions SET revoked_at=clock_timestamp() WHERE organization_id=$1 AND revoked_at IS NULL",
			[localOrganization],
		);
		expect(revocation.rowCount).toBe(1);
		const waiting = download(
			run.id,
			{ project_id: scope, cursor },
			{ cookie: second },
		);
		await waitForLocks(1);
		await blocker.query("COMMIT");
		await refused(await waiting, 401);
	} finally {
		await blocker.query("ROLLBACK");
		blocker.release();
	}
	expect(await prepared(run.id)).toHaveLength(1);
	expect(await prepared(local.baseline.run_id)).toEqual([]);
}, 15000);

test("external comparison preserves declaration identity and never creates managed work", async () => {
	const plan = { ...input, manifest: declared };
	const key = randomUUID();
	const { run } = await ok(await request("", plan, key), 201);
	const id = run.id;
	await ok(
		await request(`/${id}/attempts/batch`, {
			attempts: [measured, { ...measured, ...nextCell }],
		}),
		201,
	);
	const { run: final } = await ok(
		await request(`/${id}/seal`, { mode: "complete" }),
	);
	const before = await ok(await request(`/${id}/trials`));
	const q = selection(id);
	const result = await ok(await compare(q));
	expect(result).toMatchObject({
		source: "client_reported",
		baseline: {
			manifest: { comparison: declaration },
			sealed_by_actor_id: writer,
			reported_by_actor_id: writer,
			sealed_at: final.sealed_at,
			created_at: final.created_at,
		},
	});
	for (const field of ["is_pass", "gate", "significance", "winner"])
		expect(result.candidates[0].comparison).not.toHaveProperty(field);
	expect(await ok(await compare(q))).toEqual(result);
	expect(await ok(await request(`/${id}/trials`))).toEqual(before);
	expect(await ok(await request(`/${id}`))).toEqual(final);
	expect(await ok(await request("", plan, key))).toEqual({
		replayed: true,
		run: final,
	});
	expect((await request("", input, key)).status).toBe(409);
	expect(
		(
			await request(
				"",
				{
					...plan,
					manifest: {
						...declared,
						comparison: { ...declaration, scenario: "new" },
					},
				},
				key,
			)
		).status,
	).toBe(409);
	expect(
		(
			await request(`/${id}/attempts/batch`, {
				attempts: [{ ...measured, attempt_index: 2 }],
			})
		).status,
	).toBe(409);
	expect((await request(`/${id}/seal`, { mode: "partial" })).status).toBe(409);
	for (const table of [
		"evaluation_runs",
		"evaluation_gate_approvals",
		"experiments",
	]) {
		const managed = await pool.query(
			`SELECT count(*)::int AS n FROM ${table} WHERE project_id=$1`,
			[project],
		);
		expect(managed.rows[0].n).toBe(0);
	}
});

test("external comparison rejects undefined policies and distinguishes numeric zero from absent semantics", async () => {
	const [quality, performance, category] = declaration.metrics;
	for (const change of [
		{ version: "paired.v2" },
		{ scenario: undefined },
		{ scorer_revision: undefined },
		{ treatment: "model" },
		{ denominator: "planned" },
		{ metrics: [quality, performance] },
		{ metrics: [quality, quality, category] },
		{ metrics: [{ ...quality, aggregation: "median" }, performance, category] },
		{
			metrics: [quality, { ...performance, direction: "unordered" }, category],
		},
		{ metrics: [quality, performance, { ...category, direction: "higher" }] },
		{ metrics: [quality, performance, { ...category, formula: "custom" }] },
	]) {
		const invalid = { ...manifest, comparison: { ...declaration, ...change } };
		expect((await request("", { ...input, manifest: invalid })).status).toBe(
			400,
		);
	}
	const unitless = {
		...declared,
		definitions: manifest.definitions.map((d) => ({ ...d, unit: undefined })),
	};
	expect((await request("", { ...input, manifest: unitless })).status).toBe(
		400,
	);
	const attempts = [
		measured,
		{
			...measured,
			...nextCell,
			scores: [
				{ ...measured.scores[1], value: 5 },
				{ ...measured.scores[2], value: "b" },
			],
		},
	];
	const q = selection(await sealed({ ...input, manifest: declared }, attempts));
	const numeric = await ok(await compare({ ...q, metric: "latency" }));
	expect(numeric.baseline.summary).toMatchObject({
		median: 0,
		mean: 0,
		denominator: 1,
	});
	expect(numeric.candidates[0].comparison).toMatchObject({
		delta: 5,
		delta_unit: "metric_unit",
		changes: { regressed: 1 },
		available_median_ratio: null,
		ratio_unavailable: "nonpositive_baseline",
	});
	const unordered = await ok(await compare({ ...q, metric: "class" }));
	expect(unordered.candidates[0]).toMatchObject({
		summary: { frequencies: [{ value: "b", count: 1 }] },
		comparison: {
			paired: 1,
			reasons: ["unordered"],
			changes: null,
			delta: null,
		},
	});
	const legacy = await ok(
		await compare({
			...selection(await sealed(input, attempts)),
			metric: "latency",
			view: "trials",
		}),
	);
	expect(legacy.rows[0].baseline.cell.value).toBe(0);
	expect(legacy.candidates[0]).toMatchObject({
		summary: { median: null, denominator: 1 },
		comparison: { ratio_unavailable: "not_comparable", delta: null },
	});
});

test("external comparison evaluates mixed candidates independently against canonical pins and plans", async () => {
	const attempts = [measured, { ...measured, ...nextCell }];
	const q = selection(await sealed({ ...input, manifest: declared }, attempts));
	const variant = async (
		pins: object,
		scores: unknown[] = measured.scores,
	) => ({
		arm: "variant",
		run_id: await sealed(
			{ manifest: { ...declared, ...pins }, cells: [nextCell] },
			[{ ...measured, ...nextCell, scores }],
		),
	});
	const reordered = await variant({
		definitions: manifest.definitions
			.map((d) =>
				d.type === "categorical" ? { ...d, allowed_values: ["b", "a"] } : d,
			)
			.reverse(),
		comparison: { ...declaration, metrics: declaration.metrics.toReversed() },
	});
	const mismatched = await variant({
		scorer: "other",
		protocol: "warm",
		items: [{ item_key: cell.item_key, category: "special" }],
		comparison: { ...declaration, scenario: "test", scorer_revision: "v4" },
	});
	const policies = await variant({
		comparison: {
			...declaration,
			metrics: declaration.metrics.map((d) =>
				d.name === "exact"
					? { ...d, role: "usage", direction: "lower", version: "v2" }
					: d,
			),
		},
	});
	const units = await variant(
		{
			definitions: manifest.definitions.map((d) =>
				d.type === "numeric" ? { ...d, unit: "s" } : d,
			),
		},
		[measured.scores[0]],
	);
	const candidates = [mismatched, reordered, policies, units];
	const result = await ok(await compare({ ...q, candidates, view: "items" }));
	expect(result.candidates.map((c: { run_id: string }) => c.run_id)).toEqual(
		candidates.map((c) => c.run_id),
	);
	for (const row of [result, result.rows[0]]) {
		const [different, match, policy, unit] = row.candidates;
		expect(match.comparison).toMatchObject({
			compatibility: "strict",
			can_show_headline: true,
			changes: { unchanged: 1 },
			delta: 0,
		});
		for (const c of [different, policy, unit])
			expect(c.comparison).toMatchObject({
				compatibility: "incompatible",
				paired: 0,
				changes: null,
				delta: null,
				can_show_interval: false,
			});
		expect(different.comparison.reasons).toEqual(
			expect.arrayContaining([
				"category",
				"protocol",
				"scorer",
				"scenario",
				"scorer_revision",
			]),
		);
		expect(policy.comparison.reasons).toContain("metric_policy");
		expect(unit.comparison.reasons).toContain("definitions");
	}
	const missing = await variant(
		{ comparison: undefined, definitions: manifest.definitions.slice(1) },
		measured.scores.slice(1),
	);
	const empty = selection(
		await sealed({ manifest: declared, cells: [cell] }, [measured]),
	).candidates[0];
	const same = await variant({ arms: [{ arm: "variant", build: "b1" }] });
	const invalid = await ok(
		await compare({ ...q, candidates: [missing, empty, same] }),
	);
	for (const [i, reason] of [
		"missing_metric",
		"empty_arm",
		"same_build",
	].entries()) {
		expect(invalid.candidates[i].comparison.reasons).toContain(reason);
		expect(invalid.candidates[i].comparison.delta).toBeNull();
	}
});

test("external comparison cannot hide lost coverage, shifted exclusions or failed repeats in a group", async () => {
	const items = [
		{ item_key: "one", category: "core" },
		{ item_key: "two", category: "extra" },
		{ item_key: "three", category: "extra" },
	];
	const cells = items.flatMap(({ item_key }) => [
		{ ...cell, item_key },
		{ ...nextCell, item_key },
	]);
	const plan = { manifest: { ...declared, items }, cells };
	const attempts = cells.map((c, i) => ({
		...measured,
		...c,
		scores: [{ name: "exact", type: "boolean", value: i < 2 }],
	}));
	const changed = (i: number, outcome: string) => ({
		...attempts[i],
		outcome,
		scores: [],
	});
	const dropped = await sealed(plan, attempts.slice(0, -1), "partial");
	const shifted = await sealed(plan, [
		...attempts.slice(0, 2),
		changed(2, "excluded"),
		attempts[3],
		attempts[4],
		changed(5, "excluded"),
	]);
	const failed = await sealed(plan, [
		...attempts.slice(0, 4),
		changed(4, "failed"),
		changed(5, "unavailable"),
	]);
	for (const [id, reason] of [
		[dropped, "partial"],
		[shifted, "exclusions"],
		[failed, "outcomes"],
	] as const) {
		const result = await ok(
			await compare({ ...selection(id), view: "items", category: "core" }),
		);
		for (const side of [result, result.rows[0]]) {
			expect(side.candidates[0].comparison).toMatchObject({
				can_show_headline: false,
				can_classify_changes: false,
				can_show_interval: false,
				delta: null,
				changes: null,
			});
			expect(side.candidates[0].comparison.reasons).toContain(reason);
		}
		if (id === dropped) {
			expect(result.candidates[0].summary.rate).toBeGreaterThan(
				result.baseline.summary.rate,
			);
			expect(result.candidates[0].summary.coverage).toMatchObject({
				missing: 1,
				observed: 2,
				eligible: 2,
			});
		}
		if (id === shifted)
			expect(result.candidates[0].comparison).toMatchObject({
				paired: 1,
				shared: 3,
			});
		if (id === failed)
			expect(result.candidates[0].summary.coverage).toMatchObject({
				observed: 3,
				eligible: 2,
				unavailable: 1,
				failed: 0,
				missing: 0,
			});
	}
});

test("external comparison discloses only live exact scoped references and preserves attempt provenance", async () => {
	const trace = { trace_id: "a".repeat(32), observation_id: "1".repeat(16) };
	const id = await sealed({ manifest: declared, cells: input.cells }, [
		{ ...measured, trace },
		{ ...measured, ...nextCell },
	]);
	const q = selection(id);
	const evidence = {
		...q,
		view: "evidence",
		target: { run_id: id, ...cell, attempt_index: 1 },
	};
	const parent = {
		organization_id: organization,
		project_id: project,
		start_time: "2026-01-01 00:00:00",
		trace_id: trace.trace_id,
	};
	const child = {
		...parent,
		observation_id: trace.observation_id,
		type: "span",
	};
	await ch().insert({
		table: "traces",
		format: "JSONEachRow",
		values: [parent],
	});
	await ch().insert({
		table: "observations",
		format: "JSONEachRow",
		values: [
			{ ...child, project_id: other },
			{ ...child, trace_id: "c".repeat(32) },
		],
	});
	const hidden = await ok(await compare(evidence));
	expect(hidden.evidence.trial.attempts[0].trace).toBeNull();
	expect(JSON.stringify(hidden)).not.toContain(trace.trace_id);
	await ch().insert({
		table: "observations",
		format: "JSONEachRow",
		values: [child],
	});
	const visible = await ok(await compare(evidence));
	const trials = await ok(await request(`/${id}/trials`));
	expect(visible.evidence.trial).toEqual(trials.items[0]);
	expect(visible.evidence.trial.attempts[0]).toMatchObject({
		reported_by_actor_id: writer,
		trace,
	});
	const grouped = await ok(await compare({ ...q, view: "trials" }));
	expect(JSON.stringify(grouped)).not.toContain(trace.trace_id);
	expect(grouped.evidence).toBeNull();
});

function pairedFixture() {
	const items = Array.from({ length: 8 }, (_, i) => ({
		item_key: `case-${i}`,
		category: i < 4 ? "basic" : "hard",
	}));
	const cells = items.flatMap(({ item_key }) => [
		{ ...cell, item_key },
		{ ...nextCell, item_key },
	]);
	const attempts = cells.map((c) => {
		const i = Number(c.item_key.slice(-1));
		const variant = c.arm === "variant";
		const value = (variant ? [0, 10, 20, 40, 50, 60] : [0, 10, 20, 30, 40])[i];
		return {
			...c,
			attempt_index: 0,
			outcome: i < 6 ? "measured" : "excluded",
			scores:
				i >= 6
					? []
					: [
							{ name: "exact", type: "boolean", value: i < (variant ? 4 : 3) },
							...(value === undefined
								? []
								: [{ name: "latency", type: "numeric", unit: "ms", value }]),
						],
		};
	});
	const plan = { manifest: { ...declared, items }, cells };
	return { plan, attempts };
}

test("external comparison pins paired policy and separates paired from available samples", async () => {
	const { plan, attempts } = pairedFixture();
	const id = await sealed(plan, attempts);
	const query = selection(id);
	const result = await ok(await compare(query));
	expect(result.baseline.summary).toMatchObject({
		coverage: { planned: 8, eligible: 6, excluded: 2, missing: 0 },
		denominator: 6,
		true_count: 3,
		rate: 0.5,
	});
	expect(result.candidates[0].summary).toMatchObject({
		denominator: 6,
		true_count: 4,
		rate: 4 / 6,
	});
	expect(result.candidates[0].comparison).toMatchObject({
		compatibility: "strict",
		reasons: [],
		shared: 8,
		paired: 6,
		can_show_headline: true,
		delta_unit: "percentage_points",
		changes: { improved: 1, unchanged: 5, regressed: 0 },
	});
	expect(result.candidates[0].comparison.delta).toBeCloseTo(16.67, 2);
	expect(result.candidates[0].comparison.can_show_interval).toBe(true);
	expect(result.baseline.summary.descriptive_wilson_95.lower).toBeCloseTo(
		0.1876,
		4,
	);
	expect(result.baseline.summary.descriptive_wilson_95.upper).toBeCloseTo(
		0.8124,
		4,
	);
	const numeric = await ok(await compare({ ...query, metric: "latency" }));
	expect(numeric.baseline.summary).toMatchObject({
		median: 20,
		denominator: 5,
		omitted: 1,
	});
	expect(numeric.candidates[0].summary).toMatchObject({
		mean: 30,
		p25: 12.5,
		p75: 47.5,
		p90: 55,
	});
	expect(numeric.candidates[0].summary).toMatchObject({
		median: 30,
		denominator: 6,
		omitted: 0,
	});
	expect(numeric.candidates[0].comparison).toMatchObject({
		paired: 5,
		paired_baseline: 20,
		paired_candidate: 20,
		available_median_ratio: 1.5,
		delta: null,
		changes: null,
		can_show_headline: false,
		reasons: ["omitted_scores"],
	});
	const partial = await sealed(
		plan,
		attempts.filter((c) => c.arm !== "variant" || c.item_key !== "case-3"),
		"partial",
	);
	const incomplete = await ok(await compare(selection(partial)));
	expect(incomplete.candidates[0].summary).toMatchObject({
		coverage: { excluded: 2, missing: 1 },
		true_count: 3,
		denominator: 5,
		rate: 3 / 5,
	});
	expect(incomplete.candidates[0].comparison).toMatchObject({
		can_show_headline: false,
		delta: null,
		changes: null,
	});
	expect(incomplete.candidates[0].comparison.reasons).toContain("partial");
	expect((await ok(await request())).items[0].manifest).not.toHaveProperty(
		"comparison",
	);
});

test("external comparison preserves signed medians from stored scores", async () => {
	const items = ["case-1", "case-2"].map((item_key) => ({
		item_key,
		category: "basic",
	}));
	const cells = items.flatMap(({ item_key }) => [
		{ ...cell, item_key },
		{ ...nextCell, item_key },
	]);
	const values = [-5_000_000_000_000_000, 0.25, 5_000_000_000_000_001, 0.25];
	const attempts = cells.map((c, index) => ({
		...measured,
		...c,
		scores: [
			{ name: "latency", type: "numeric", unit: "ms", value: values[index] },
		],
	}));
	const id = await sealed(
		{ manifest: { ...declared, items }, cells },
		attempts,
	);
	const result = await ok(
		await compare({ ...selection(id), metric: "latency" }),
	);
	expect(result.baseline.summary.median).toBe(0.5);
	expect(result.candidates[0].comparison).toMatchObject({
		compatibility: "strict",
		paired: 2,
		can_show_headline: true,
		paired_baseline: 0.5,
		paired_candidate: 0.25,
		delta: -0.25,
		delta_unit: "metric_unit",
		can_show_ratio: true,
		available_median_ratio: 0.5,
	});
});

test("external comparison pages categories, sparse trials and exact attempts without crossing selections", async () => {
	const items = [
		{ item_key: "a", category: "route" },
		{ item_key: "b", category: "route" },
		{ item_key: "a0", category: "billing" },
	];
	const cells = [
		...items.map((i) => ({ ...cell, item_key: i.item_key })),
		{ ...cell, item_key: "a", trial_index: 10 },
		{ ...cell, item_key: "a", trial_index: 2 },
	]
		.reverse()
		.flatMap((c) => [c, { ...c, arm: "variant" }]);
	const plan = { manifest: { ...declared, items }, cells };
	const attempts = cells.map((c) => ({
		...measured,
		...c,
		scores: [{ name: "exact", type: "boolean", value: c.arm === "variant" }],
	}));
	const first = {
		...attempts[0],
		attempt_index: 0,
		scores: [{ name: "exact", type: "boolean", value: true }],
	};
	const id = await sealed(plan, [...attempts, first]);
	const q = selection(id);
	const categories = await ok(await compare({ ...q, view: "categories" }));
	expect(categories.rows.map((r: { category: string }) => r.category)).toEqual([
		"billing",
		"route",
	]);
	expect(categories.rows[1].candidates[0].comparison).toMatchObject({
		paired: 4,
		delta: 100,
		changes: { improved: 4 },
	});
	expect(categories.baseline.summary.descriptive_wilson_95).toBeNull();
	const itemsPage = await ok(
		await compare({ ...q, view: "items", category: "route" }),
	);
	expect(itemsPage.rows).toMatchObject([
		{ item_key: "a", baseline: { summary: { coverage: { planned: 3 } } } },
		{ item_key: "b" },
	]);
	const page = { ...q, view: "trials", item_key: "a", limit: 2 };
	const p1 = await ok(await compare(page));
	expect(p1.rows).toMatchObject([
		{ trial_index: 0 },
		{
			trial_index: 2,
			baseline: { cell: { value: false, attempt_index: 1 } },
			candidates: [{ change: "improved" }],
		},
	]);
	expect(p1.rows[0].candidates[0].comparison.can_show_interval).toBe(false);
	expect(p1.next_cursor).toBeString();
	expect(await ok(await compare(page))).toEqual(p1);
	const next = { ...page, cursor: p1.next_cursor };
	expect(await ok(await compare(next))).toMatchObject({
		rows: [{ trial_index: 10 }],
		next_cursor: null,
	});
	const otherId = await sealed(plan, attempts, "complete", other);
	expect((await compare(next, other)).status).toBe(404);
	expect(
		(await compare({ ...next, ...selection(otherId), view: "trials" }, other))
			.status,
	).toBe(400);
	for (const change of [
		{ cursor: "bad" },
		{ metric: "class" },
		{ category: "route" },
		{ item_key: "b" },
		{ baseline: q.candidates[0], candidates: [q.baseline] },
		{ limit: 21 },
	])
		expect((await compare({ ...next, ...change })).status).toBe(400);
	const target = { ...q.baseline, item_key: "a", trial_index: 2 };
	const evidence = { ...q, view: "evidence", target };
	const history = await ok(await compare(evidence));
	expect(history.evidence).toMatchObject({
		run_id: id,
		trial: {
			latest_attempt_index: 1,
			attempts: [
				{ attempt_index: 1, trace: null, reported_by_actor_id: writer },
				{ attempt_index: 0, trace: null },
			],
		},
	});
	for (const change of [
		{ trial_index: 3 },
		{ attempt_index: 7 },
		{ arm: "wrong" },
		{ run_id: randomUUID() },
	])
		expect(
			(await compare({ ...evidence, target: { ...target, ...change } })).status,
		).toBe(404);
	const partial = await sealed(plan, attempts.slice(1), "partial");
	const missing = await ok(
		await compare({ ...page, ...selection(partial), view: "trials" }),
	);
	expect(missing.rows[0].candidates[0].comparison.delta).toBeNull();
	expect(missing.rows[1].baseline.cell).toMatchObject({
		outcome: null,
		value: null,
		attempt_index: null,
	});
	expect(missing.rows[1].candidates[0].change).toBeNull();
});

test("external comparison filters rows without losing differently categorized counterparts", async () => {
	const run = async (candidate: boolean) => {
		const category = candidate ? "special" : "basic";
		const items = [
			{ item_key: "a", category },
			{ item_key: "a0", category },
			{ item_key: "b", category: "other" },
		];
		const arm = candidate ? "variant" : "control";
		const cells = [
			...items.map(({ item_key }) => ({ arm, item_key, trial_index: 0 })),
			...(candidate ? [2, 1] : [10, 2, 1]).map((trial_index) => ({
				arm,
				item_key: "a",
				trial_index,
			})),
		];
		const attempts = cells
			.filter((c) => !candidate || c.trial_index !== 2)
			.map((c) => ({
				...c,
				attempt_index: 1,
				outcome: "measured",
				scores: [{ name: "exact", type: "boolean", value: candidate }],
			}));
		return sealed(
			{ manifest: { ...declared, items }, cells },
			attempts,
			candidate ? "partial" : "complete",
		);
	};
	const q = {
		...selection(await run(false)),
		candidates: [{ run_id: await run(true), arm: "variant" }],
	};
	const whole = await ok(await compare(q));
	const incompatible = {
		compatibility: "incompatible",
		can_show_headline: false,
		delta: null,
		paired: 0,
	};
	expect(whole.candidates[0].comparison).toMatchObject(incompatible);
	expect(whole.candidates[0].comparison.reasons).toContain("category");
	expect(whole.baseline.summary.denominator).toBe(6);
	expect(whole.candidates[0].summary.denominator).toBe(4);
	const grouped = await ok(await compare({ ...q, view: "categories" }));
	expect(grouped.rows).toMatchObject([
		{ category: "basic", candidates: [{ category: null }] },
		{ category: "other" },
		{ category: "special", baseline: { category: null } },
	]);
	for (const category of ["basic", "special"]) {
		const items = { ...q, view: "items", category, limit: 1 };
		const first = await ok(await compare(items));
		expect(first.rows).toMatchObject([
			{
				item_key: "a",
				baseline: {
					category: "basic",
					summary: { coverage: { planned: 4 }, denominator: 4, rate: 0 },
				},
				candidates: [
					{
						category: "special",
						summary: {
							coverage: { planned: 3, missing: 1 },
							denominator: 2,
							rate: 1,
						},
						comparison: {
							...incompatible,
							shared: 3,
							both_supplied: 2,
							baseline_only: 1,
							candidate_only: 0,
						},
					},
				],
			},
		]);
		expect(first.next_cursor).toBeString();
		const next = await ok(
			await compare({ ...items, cursor: first.next_cursor }),
		);
		expect(next).toMatchObject({
			rows: [{ item_key: "a0" }],
			next_cursor: null,
		});
		const trials = { ...q, view: "trials", category, item_key: "a", limit: 1 };
		const excluded = await ok(await compare({ ...trials, item_key: "b" }));
		expect(excluded.rows).toEqual([]);
		const indices = category === "basic" ? [0, 1, 2, 10] : [0, 1, 2];
		let cursor: string | undefined;
		for (const trial_index of indices) {
			const page = await ok(await compare({ ...trials, cursor }));
			expect(page.baseline).toEqual(whole.baseline);
			expect(page.candidates).toEqual(whole.candidates);
			expect(page.rows).toHaveLength(1);
			const row = page.rows[0];
			expect(row).toMatchObject({
				item_key: "a",
				trial_index,
				baseline: {
					category: "basic",
					cell: { attempt_index: 1, outcome: "measured", value: false },
				},
			});
			const right = row.candidates[0];
			expect(right.comparison).toMatchObject(incompatible);
			expect(right.change).toBeNull();
			if (trial_index === 10) {
				expect(right).toMatchObject({
					category: null,
					cell: null,
					summary: { coverage: { planned: 0, missing: 0 }, denominator: 0 },
					comparison: { shared: 0, baseline_only: 1 },
				});
			} else if (trial_index === 2) {
				expect(right).toMatchObject({
					category: "special",
					cell: { attempt_index: null, outcome: null, value: null },
					summary: { coverage: { planned: 1, missing: 1 }, denominator: 0 },
					comparison: { shared: 1, both_supplied: 0 },
				});
			} else {
				expect(right).toMatchObject({
					category: "special",
					cell: { attempt_index: 1, outcome: "measured", value: true },
					summary: { denominator: 1 },
					comparison: { shared: 1, both_supplied: 1 },
				});
			}
			cursor = page.next_cursor;
			if (trial_index === indices.at(-1)) expect(cursor).toBeNull();
			else expect(cursor).toBeString();
		}
	}
});

test("external comparison continues at a whole item when wide distributions reach the byte limit", async () => {
	const values = Array.from({ length: 32 }, (_, i) =>
		`label-${i}`.padEnd(48, "x"),
	);
	const definitions = Array.from({ length: 16 }, (_, i) => ({
		name: `metric-${i}`.padEnd(48, "x"),
		type: "categorical",
		allowed_values: values,
	}));
	const metric = definitions[0]!.name;
	const metrics = definitions.map(({ name }) => ({
		...declaration.metrics[2],
		name,
	}));
	const items = Array.from({ length: 20 }, (_, i) => ({
		item_key: `item-${i}`,
		category: "routing",
	}));
	const cells = items.flatMap(({ item_key }) =>
		Array.from({ length: 5 }, (_, trial_index) => ({
			...cell,
			item_key,
			trial_index,
		})),
	);
	const attempts = cells.map((c) => ({
		...measured,
		...c,
		scores: [
			{ name: metric, type: "categorical", value: values[c.trial_index] },
		],
	}));
	const sides = [];
	for (let i = 0; i < 5; i++) {
		const plan = {
			...manifest,
			arms: [{ arm: cell.arm, build: `build-${i}` }],
			items,
			definitions,
			comparison: { ...declaration, metrics },
		};
		const run_id = await sealed({ manifest: plan, cells }, attempts);
		sides.push({ run_id, arm: cell.arm });
	}
	const query = {
		version: "comparison.v1",
		view: "items",
		baseline: sides[0],
		candidates: sides.slice(1),
		metric,
	};
	const read = async (cursor?: string) => {
		const response = await compare({ ...query, cursor });
		expect(
			(await response.clone().arrayBuffer()).byteLength,
		).toBeLessThanOrEqual(256 * 1024);
		const page = await ok(response);
		expect(page.baseline.summary.denominator).toBe(cells.length);
		for (const row of page.rows) {
			expect(row.candidates).toHaveLength(4);
			for (const side of [row.baseline, ...row.candidates])
				expect(side.summary.frequencies).toHaveLength(5);
		}
		return page;
	};
	const first = await read();
	expect(first.rows.length).toBeLessThan(items.length);
	expect(first.next_cursor).toBeString();
	const last = await read(first.next_cursor);
	expect(last.next_cursor).toBeNull();
	expect([...first.rows, ...last.rows].map((row) => row.item_key)).toEqual(
		items.map((i) => i.item_key).sort(),
	);
}, 30000);

test("external comparison bounds five trace-free CI arms without truncating denominators", async () => {
	const cells = Array.from({ length: 10000 }, (_, trial_index) => ({
		...cell,
		trial_index,
	}));
	const sides = [];
	for (let index = 0; index < 5; index++) {
		const ci = {
			...declared,
			runner: "ci",
			scorer: "checks",
			comparison: { ...declaration, suite: "compiler", scenario: "smoke" },
			arms: [{ arm: "control", build: `revision-${index}` }],
		};
		const id = await sealed(
			{ manifest: ci, cells },
			cells.slice(0, 100).map((c) => ({
				...c,
				attempt_index: 0,
				outcome: "measured",
				scores: [{ name: "exact", type: "boolean", value: false }],
			})),
			"partial",
		);
		sides.push({ run_id: id, arm: "control" });
	}
	const query = {
		version: "comparison.v1",
		view: "trials",
		baseline: sides[0],
		candidates: sides.slice(1),
		metric: "exact",
	};
	const response = await compare(query);
	expect((await response.clone().arrayBuffer()).byteLength).toBeLessThanOrEqual(
		256 * 1024,
	);
	const page = await ok(response);
	expect(page.rows).toHaveLength(20);
	for (const side of [page.baseline, ...page.candidates])
		expect(side.summary).toMatchObject({
			coverage: { planned: 10000, eligible: 100, missing: 9900 },
			denominator: 100,
			rate: 0,
		});
	expect(page.next_cursor.length).toBeLessThanOrEqual(320);
	const next = { ...query, cursor: page.next_cursor };
	expect((await ok(await compare(next))).rows[0].trial_index).toBe(20);
	expect(
		(await compare({ ...next, candidates: query.candidates.toReversed() }))
			.status,
	).toBe(400);
}, 60000);

function download(
	id: string,
	options: Record<string, string> = {},
	headers: Record<string, string> = {},
	method = "GET",
	extra = "",
) {
	const query = new URLSearchParams({
		project_id: project,
		format: "external-export.v1",
		projection: "comparison.v1",
		history: "latest",
		...options,
	});
	return fetch(`${server.url.origin}${root}/${id}/export?${query}${extra}`, {
		method,
		headers: { authorization: adminAuth!, ...headers },
		redirect: "error",
	});
}

async function prepared(id: string) {
	return (
		await pool.query(
			"SELECT organization_id,project_id,actor_id,run_id FROM external_export_page_audit_events WHERE run_id=$1",
			[id],
		)
	).rows;
}

async function refused(response: Response, status: number) {
	expect(response.status).toBe(status);
	expect(response.headers.get("cache-control")).toBe("no-store");
	for (const name of [
		"x-glasshouse-export-id",
		"x-glasshouse-next-cursor",
		"content-disposition",
	])
		expect(response.headers.has(name)).toBe(false);
	const body = await response.text();
	if (body) {
		expect(response.headers.get("content-type")).toStartWith(
			"application/json",
		);
		expect(Object.keys(JSON.parse(body)).sort()).toEqual(["code", "message"]);
	}
	expect(body).not.toContain("export_manifest");
	expect(body).not.toContain("export_end");
	return body;
}

test("external export prepares one scoped Admin page before releasing HTTP bytes", async () => {
	const id = await sealed(input, [measured], "partial");
	const before = await ok(await request(`/${id}`));
	const response = await download(id);
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("application/x-ndjson");
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("content-disposition")).toBe(
		'attachment; filename="external-evidence.jsonl"',
	);
	const actor = await pool.query(
		"SELECT actor_id FROM actor_identities WHERE organization_id=$1 AND canonical_subject='admin'",
		[organization],
	);
	expect(await prepared(id)).toEqual([
		{
			organization_id: organization,
			project_id: project,
			actor_id: actor.rows[0].actor_id,
			run_id: id,
		},
	]);
	const revision = response.headers.get("x-glasshouse-export-id");
	expect(revision).toMatch(/^[0-9a-f]{64}$/);
	expect(response.headers.get("x-glasshouse-next-cursor")).toMatch(
		/^[A-Za-z0-9_-]{1,320}$/,
	);
	expect(JSON.parse(await response.text())).toMatchObject({
		kind: "export_manifest",
		export_id: revision,
		run_id: id,
		state: "sealed_partial",
		source: "client_reported",
	});
	expect(await ok(await request(`/${id}`))).toEqual(before);
});

test("external export keeps ordinary reads but refuses non-Admin and non-GET pages without auditing", async () => {
	const id = await sealed(input, [measured], "partial");
	const before = await ok(await request(`/${id}/trials`));
	const { secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: project,
		created_by_actor_id: writer,
		name: "export-test",
	});
	for (const authorization of ["", `Bearer ${secret}`])
		await refused(await download(id, {}, { authorization }), 401);
	await refused(
		await download(id, {}, { origin: "https://unrelated.invalid" }),
		403,
	);
	await refused(
		await download(id, {}, { "sec-fetch-site": "cross-site" }),
		403,
	);
	const hidden = await refused(
		await download(id, {}, { authorization: writerAuth! }),
		404,
	);
	expect(await refused(await download(id, { project_id: other }), 404)).toBe(
		hidden,
	);
	expect(await refused(await download(randomUUID()), 404)).toBe(hidden);
	expect(await refused(await download(id, {}, {}, "HEAD"), 405)).toBe("");
	await refused(await download(id, {}, {}, "POST"), 405);
	expect(await ok(await request(`/${id}/trials`))).toEqual(before);
	expect((await compare(selection(id))).status).toBe(200);
	expect(await prepared(id)).toEqual([]);
});

test("external export rejects ambiguous selectors, open runs and mismatched continuations without a page", async () => {
	const { run } = await ok(await request("", input), 201);
	await refused(await download(run.id), 409);
	await refused(
		await download(run.id, {}, { authorization: writerAuth! }),
		404,
	);
	await ok(await request(`/${run.id}/seal`, { mode: "partial" }));
	const id = String(run.id);
	for (const [key, value] of Object.entries({
		project_id: project,
		format: "external-export.v1",
		projection: "comparison.v1",
		history: "all",
		limit: "1",
		byte_limit: "262144",
		cursor: "abc",
	}))
		await refused(
			await download(id, { [key]: value }, {}, "GET", `&${key}=${value}`),
			400,
		);
	for (const [key, value] of [
		["project_id", ""],
		["history", "full"],
		["format", "csv"],
		["projection", "v2"],
		["cursor", ""],
		["cursor", "bad"],
		["cursor", "a".repeat(321)],
		["limit", "0"],
		["limit", "21"],
		["byte_limit", "0"],
		["byte_limit", "262145"],
		["byte_limit", "1e4"],
		["continuation", "unknown"],
		["filter[project_id]", project],
	] as const)
		await refused(await download(id, { [key]: value }), 400);
	await refused(await download("latest"), 400);
	await refused(
		await download(id, {}, { "x-glasshouse-project-id": other }),
		400,
	);
	await refused(await download(id, { byte_limit: "1" }), 413);
	expect(await prepared(id)).toEqual([]);
	const start = await download(
		id.toUpperCase(),
		{ project_id: project.toUpperCase() },
		{ "x-glasshouse-project-id": project },
	);
	expect(start.status).toBe(200);
	const cursor = start.headers.get("x-glasshouse-next-cursor")!;
	const sibling = await sealed(input, [], "partial");
	await refused(await download(sibling, { cursor }), 400);
	await refused(await download(id, { history: "all", cursor }), 400);
	await refused(await download(id, { cursor: `${cursor}x` }), 400);
	const position = JSON.parse(Buffer.from(cursor, "base64url").toString());
	position[2] = 9999;
	await refused(
		await download(id, {
			cursor: Buffer.from(JSON.stringify(position)).toString("base64url"),
		}),
		400,
	);
	expect(await prepared(sibling)).toEqual([]);
	expect(await prepared(id)).toHaveLength(1);
});

test("external export reconstructs both histories across retry and terminal byte boundaries without telemetry", async () => {
	const trace = { trace_id: "d".repeat(32), observation_id: "e".repeat(16) };
	const id = await sealed({ ...input, manifest: declared }, [
		{ ...measured, trace, attempt_index: 0 },
		{ ...nextCell, attempt_index: 7, outcome: "failed", scores: [] },
		{ ...measured, ...nextCell, attempt_index: 2 },
	]);
	const before = await ok(await compare(selection(id)));
	let pages = 0;
	const read = async (params: Record<string, string>) => {
		const response = await download(id, params);
		expect(response.status).toBe(200);
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect(bytes.length).toBeLessThanOrEqual(
			Number(params.byte_limit ?? 262144),
		);
		expect(bytes.at(-1)).toBe(10);
		pages++;
		return {
			text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
			revision: response.headers.get("x-glasshouse-export-id"),
			next: response.headers.get("x-glasshouse-next-cursor"),
		};
	};
	const revisions = new Set<string>();
	const lookup = spyOn(ch(), "query").mockRejectedValue(
		new Error("unexpected lookup"),
	);
	try {
		for (const history of ["latest", "all"]) {
			const start = await read({ history });
			const revision = start.revision!;
			revisions.add(revision);
			let text = start.text;
			let cursor = start.next;
			while (cursor) {
				expect(pages).toBeLessThan(50);
				const options = { history, cursor, limit: "1" };
				const page = await read(options);
				expect(page.revision).toBe(revision);
				expect(await read(options)).toEqual(page);
				text += page.text;
				cursor = page.next;
				if (!cursor) {
					const size = Buffer.byteLength(page.text);
					expect(await read({ ...options, byte_limit: String(size) })).toEqual(
						page,
					);
					await refused(
						await download(id, { ...options, byte_limit: String(size - 1) }),
						413,
					);
				}
			}
			let wide = start.text;
			cursor = start.next;
			while (cursor) {
				expect(pages).toBeLessThan(50);
				const page = await read({ history, cursor, limit: "20" });
				wide += page.text;
				cursor = page.next;
			}
			expect(wide).toBe(text);
			for (const value of [
				trace.trace_id,
				trace.observation_id,
				writer,
				project,
				organization,
				"retry_key",
				"reported_by_actor_id",
				"batch_id",
				"trace_id",
				"observation_id",
			])
				expect(text).not.toContain(value);
			const rows = text
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(rows.map((r) => r.kind)).toEqual([
				"export_manifest",
				"metric_definition",
				"metric_definition",
				"metric_definition",
				"item",
				"trial",
				"trial",
				"export_end",
			]);
			for (const row of rows)
				expect(row).toMatchObject({
					history,
					export_id: revision,
					format: "external-export.v1",
					projection: "comparison.v1",
				});
			expect(rows[0]).toMatchObject({
				state: "sealed_complete",
				run_id: id,
				manifest: {
					runner: manifest.runner,
					comparison: { scenario: declaration.scenario },
				},
			});
			expect(rows[4]).toMatchObject({ category: "basic", item_key: "case-1" });
			expect(rows[5].attempts).toEqual([
				{
					attempt_index: 0,
					outcome: "measured",
					scores: [measured.scores[2], measured.scores[0], measured.scores[1]],
				},
			]);
			expect(
				rows[6].attempts.map((a: { attempt_index: number }) => a.attempt_index),
			).toEqual(history === "all" ? [7, 2] : [7]);
			expect(rows[6].attempts[0].outcome).toBe("failed");
			expect(rows[7]).toMatchObject({
				record_count: rows.length,
				trial_count: 2,
				attempt_count: history === "all" ? 3 : 2,
			});
		}
		expect(lookup).not.toHaveBeenCalled();
	} finally {
		lookup.mockRestore();
	}
	expect(revisions.size).toBe(2);
	expect(await prepared(id)).toHaveLength(pages);
	expect(await ok(await compare(selection(id)))).toEqual(before);
}, 15000);

async function pairedExport(id: string, history: string, limit: number) {
	const pages: Buffer[] = [];
	let cursor: string | null = null;
	let revision: string | null = null;
	do {
		expect(pages.length).toBeLessThan(30);
		const response = await download(id, {
			history,
			limit: String(limit),
			byte_limit: "4096",
			...(cursor ? { cursor } : {}),
		});
		expect(response.status).toBe(200);
		const headers = response.headers;
		expect(headers.get("content-type")).toBe("application/x-ndjson");
		revision ??= headers.get("x-glasshouse-export-id");
		expect(revision).toMatch(/^[0-9a-f]{64}$/);
		expect(headers.get("x-glasshouse-export-id")).toBe(revision);
		cursor = headers.get("x-glasshouse-next-cursor");
		if (cursor !== null) expect(cursor).toMatch(/^[A-Za-z0-9_-]{1,320}$/);
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(bytes.length).toBeLessThanOrEqual(4096);
		expect(bytes.at(-1)).toBe(10);
		const lines = bytes.toString().slice(0, -1).split("\n");
		const terminal = JSON.parse(lines.at(-1)!).kind === "export_end";
		expect(terminal).toBe(cursor === null);
		const records = lines.length - Number(terminal);
		expect(records).toBeGreaterThan(0);
		expect(records).toBeLessThanOrEqual(limit);
		pages.push(bytes);
	} while (cursor !== null);
	return { revision, bytes: Buffer.concat(pages) };
}

test("external export preserves paired comparison inputs across raw HTTP page sizes and histories", async () => {
	const { plan, attempts } = pairedFixture();
	for (const partial of [false, true]) {
		const reported = partial
			? [
					{
						...nextCell,
						item_key: "case-4",
						attempt_index: 7,
						outcome: "failed",
						scores: [],
					},
					...attempts.filter(
						(c) => c.arm !== "variant" || c.item_key !== "case-3",
					),
				]
			: attempts;
		const id = await sealed(plan, reported, partial ? "partial" : "complete");
		const native = await ok(
			await compare({ ...selection(id), view: "trials" }),
		);
		expect(native.next_cursor).toBeNull();
		expect(native.candidates[0].comparison).toMatchObject({
			compatibility: "strict",
			paired: partial ? 4 : 6,
			can_show_headline: !partial,
		});
		const revisions = new Set<string>();
		for (const history of ["all", "latest"]) {
			const { revision, bytes } = await pairedExport(id, history, 1);
			expect(await pairedExport(id, history, 20)).toEqual({ revision, bytes });
			revisions.add(revision!);
			const rows = bytes
				.toString()
				.slice(0, -1)
				.split("\n")
				.map((line) => JSON.parse(line));
			for (const row of rows)
				expect(row).toMatchObject({ history, export_id: revision });
			expect(rows[0]).toMatchObject({ kind: "export_manifest", run_id: id });
			expect(rows.at(-1)).toMatchObject({
				kind: "export_end",
				record_count: rows.length,
				trial_count: plan.cells.length,
				missing_count: Number(partial),
				attempt_count:
					reported.length - Number(partial && history === "latest"),
			});
			const trials = rows.filter((row) => row.kind === "trial");
			expect(trials).toHaveLength(plan.cells.length);
			for (const [i, trial] of trials.entries()) {
				expect(trial).toMatchObject({ ...plan.cells[i], position: i + 1 });
				const pair = native.rows.find(
					(row: Pick<typeof cell, "item_key" | "trial_index">) =>
						row.item_key === trial.item_key &&
						row.trial_index === trial.trial_index,
				);
				const side =
					trial.arm === "control" ? pair.baseline : pair.candidates[0];
				const latest = trial.attempts[0];
				expect(trial.missing).toBe(!latest);
				expect(trial.latest_attempt_index).toBe(latest?.attempt_index ?? null);
				expect(side.cell).toEqual({
					attempt_index: trial.latest_attempt_index,
					outcome: latest?.outcome ?? null,
					value:
						latest?.scores.find(
							(score: { name: string }) => score.name === "exact",
						)?.value ?? null,
				});
				if (partial && trial.arm === "variant" && trial.item_key === "case-4") {
					expect(latest.outcome).toBe("failed");
					expect(
						trial.attempts.map(
							(a: { attempt_index: number }) => a.attempt_index,
						),
					).toEqual(history === "all" ? [7, 0] : [7]);
				}
			}
		}
		expect(revisions.size).toBe(2);
	}
}, 30000);

test("external export audit rejects a mismatched Project and survives authorized deletion without UUID reuse", async () => {
	const scope = randomUUID();
	await pool.query(
		"INSERT INTO projects(id,organization_id,name,slug) VALUES ($1,$2,'Page audit','page-audit')",
		[scope, organization],
	);
	const id = await sealed(input, [], "partial", scope);
	const { rows } = await pool.query(
		"SELECT actor_id FROM actor_identities WHERE organization_id=$1 AND canonical_subject='admin'",
		[organization],
	);
	const record = (target: string, actor = rows[0].actor_id) =>
		pool.query(
			"INSERT INTO external_export_page_audit_events (organization_id,project_id,actor_id,run_id) VALUES ($1,$2,$3,$4)",
			[organization, target, actor, id],
		);
	await expect(record(other)).rejects.toMatchObject({ code: "23503" });
	await expect(record(scope, writer)).rejects.toMatchObject({ code: "23503" });
	expect(await prepared(id)).toEqual([]);
	expect((await download(id, { project_id: scope })).status).toBe(200);
	const deleted = await app.request(`/v1/projects/${scope}`, {
		method: "DELETE",
		headers: { authorization: adminAuth!, "content-type": "application/json" },
		body: JSON.stringify({ confirmation_name: "Page audit" }),
	});
	expect(deleted.status).toBe(204);
	await refused(await download(id, { project_id: scope }), 404);
	await expect(record(scope)).rejects.toMatchObject({ code: "23503" });
	expect(await prepared(id)).toHaveLength(1);
	await expect(
		pool.query(
			"INSERT INTO projects(id,organization_id,name,slug) VALUES ($1,$2,'Reused','reused')",
			[scope, organization],
		),
	).rejects.toMatchObject({
		code: "23505",
		message: "project UUID has retained audit provenance",
	});
}, 30000);

test("external export rechecks destructive authority after role and archive lock waits on resume", async () => {
	const id = await sealed(input, [measured], "partial");
	const role = (name: string) =>
		pool.query(
			"UPDATE organization_actor_roles SET role=$3 WHERE organization_id=$1 AND actor_id=$2",
			[organization, writer, name],
		);
	const headers = { authorization: writerAuth! };
	for (const demote of [true, false]) {
		await role("admin");
		const first = await download(id, {}, headers);
		expect(first.status).toBe(200);
		const cursor = first.headers.get("x-glasshouse-next-cursor")!;
		const blocker = await pool.connect();
		try {
			await blocker.query("BEGIN");
			if (demote)
				await blocker.query(
					"UPDATE organization_actor_roles SET role='read_only' WHERE organization_id=$1 AND actor_id=$2",
					[organization, writer],
				);
			else
				await blocker.query(
					"UPDATE projects SET status='archived',archived_at=now(),archived_by='admin' WHERE id=$1",
					[project],
				);
			const waiting = download(id, { cursor }, headers);
			await waitForLocks(1);
			await blocker.query("COMMIT");
			await refused(await waiting, 404);
			await refused(await download(id, { cursor }, headers), 404);
			if (demote) {
				expect((await request(`/${id}`)).status).toBe(200);
				expect((await compare(selection(id))).status).toBe(200);
			}
		} finally {
			await blocker.query("ROLLBACK");
			blocker.release();
			if (!demote)
				expect(
					(
						await app.request(`/v1/projects/${project}/restore`, {
							method: "POST",
							headers: { authorization: adminAuth! },
						})
					).status,
				).toBe(200);
			await role("user");
		}
	}
	expect(await prepared(id)).toHaveLength(2);
}, 15000);

test("external export fails closed on incomplete sealed storage and bounded audit lock contention", async () => {
	const incomplete = randomUUID();
	await pool.query(
		`INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
 VALUES ($1,$2,$3,$4,$5,$6,2)`,
		[incomplete, organization, project, writer, randomUUID(), manifest],
	);
	await pool.query(
		`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode)
 VALUES ($1,$2,$3,$4,$5,'partial')`,
		[organization, project, incomplete, writer, randomUUID()],
	);
	const failure = await refused(await download(incomplete), 500);
	expect(JSON.parse(failure)).toEqual({
		code: "INTERNAL",
		message: "External evaluation request failed",
	});
	expect(await prepared(incomplete)).toEqual([]);
	const id = await sealed(input, [], "partial");
	const blocker = await pool.connect();
	try {
		await blocker.query("BEGIN");
		await blocker.query("SELECT lock_project_audit_provenance($1)", [project]);
		const pending = download(id);
		await waitForLocks(1);
		expect(await refused(await pending, 500)).toBe(failure);
		expect(await prepared(id)).toEqual([]);
	} finally {
		await blocker.query("ROLLBACK");
		blocker.release();
	}
}, 10000);

test("external export withholds data on audit insert and commit failures", async () => {
	const id = await sealed(input, [measured], "partial");
	for (const timing of ["BEFORE", "DEFERRED"]) {
		const trigger =
			timing === "BEFORE"
				? "TRIGGER fault BEFORE INSERT ON external_export_page_audit_events"
				: "CONSTRAINT TRIGGER fault AFTER INSERT ON external_export_page_audit_events DEFERRABLE INITIALLY DEFERRED";
		await pool.query(`CREATE FUNCTION reject_page() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$;
			CREATE ${trigger} FOR EACH ROW EXECUTE FUNCTION reject_page()`);
		try {
			expect(JSON.parse(await refused(await download(id), 500))).toEqual({
				code: "INTERNAL",
				message: "External evaluation request failed",
			});
			expect(await prepared(id)).toEqual([]);
		} finally {
			await pool.query(
				"DROP TRIGGER fault ON external_export_page_audit_events; DROP FUNCTION reject_page()",
			);
		}
	}
	expect((await download(id)).status).toBe(200);
	expect(await prepared(id)).toHaveLength(1);
});

test("external Project deletion clears private evidence and preserves the other scope and lifecycle audit", async () => {
	const key = randomUUID();
	const make = async (scope: string) => {
		const {
			run: { id },
		} = await ok(
			await request("", { ...input, manifest: declared }, key, scope),
			201,
		);
		await ok(await request(`/${id}/attempts/batch`, batch, key, scope), 201);
		await ok(await request(`/${id}/seal`, { mode: "partial" }, key, scope));
		await ok(
			await request("", { ...input, predecessor_id: id }, randomUUID(), scope),
			201,
		);
		return id;
	};
	const target = await make(project),
		retained = await make(other);
	const prior = await pool.query(
		`INSERT INTO project_lifecycle_audit_events (organization_id,project_id,actor_subject,event_type)
	 VALUES ($1,$2,'admin','project_created') RETURNING *`,
		[organization, project],
	);
	const siblingKeys = async () =>
		(
			await pool.query(
				`SELECT * FROM external_evaluation_revision_keys
	 WHERE organization_id=$1 AND project_id=$2 ORDER BY run_id,arm`,
				[organization, other],
			)
		).rows;
	const retainedKeys = await siblingKeys();
	expect(retainedKeys.filter((k) => k.run_id === retained)).toHaveLength(2);
	expect((await ok(await status())).run.run_id).toBe(target);
	const base = {
		organization_id: organization,
		trace_id: "f".repeat(32),
		start_time: "2026-01-01 01:02:03",
	};
	await ch().insert({
		table: "traces",
		format: "JSONEachRow",
		values: [project, other].map((project_id) => ({ ...base, project_id })),
	});
	const deleted = await app.request(`/v1/projects/${project}`, {
		method: "DELETE",
		headers: { authorization: adminAuth!, "content-type": "application/json" },
		body: JSON.stringify({ confirmation_name: "Synthetic" }),
	});
	expect(deleted.status).toBe(204);
	expect(await siblingKeys()).toEqual(retainedKeys);
	expect((await ok(await status(revision, other))).run.run_id).toBe(retained);
	expect((await status()).status).toBe(404);
	expect(
		(
			await pool.query(
				"SELECT * FROM project_lifecycle_audit_events WHERE organization_id=$1 AND project_id=$2 AND id=$3",
				[organization, project, prior.rows[0].id],
			)
		).rows,
	).toEqual(prior.rows);
	for (const table of [
		"runs",
		"cells",
		"batches",
		"attempts",
		"seals",
		"revision_keys",
	]) {
		const scopes = await pool.query(
			`SELECT DISTINCT project_id FROM external_evaluation_${table} WHERE organization_id=$1`,
			[organization],
		);
		expect(scopes.rows).toEqual([{ project_id: other }]);
	}
	const traces = await ch().query({
		query:
			"SELECT DISTINCT project_id FROM traces WHERE organization_id={org:String}",
		query_params: { org: organization },
		format: "JSONEachRow",
	});
	expect(await traces.json()).toEqual([{ project_id: other }]);
	const audit = await pool.query(
		"SELECT result FROM project_lifecycle_audit_events WHERE organization_id=$1 AND project_id=$2 AND event_type='deletion_completed'",
		[organization, project],
	);
	expect(audit.rows).toEqual([{ result: { stage: "completed" } }]);
	expect((await request(`/${target}`)).status).toBe(404);
	expect(
		(await ok(await request(`/${retained}`, undefined, key, other))).state,
	).toBe("sealed_partial");
}, 30000);

async function historyProject() {
	const scope = randomUUID();
	await pool.query(
		"INSERT INTO projects(id,organization_id,name,slug) VALUES($1,$2,'History',$3)",
		[scope, organization, `history-${scope}`],
	);
	return scope;
}

test("external history rejects invalid selections and rechecks principal and cursor scope", async () => {
	const scope = await historyProject();
	const plan = { ...input, manifest: declared };
	const legacy = await sealed(input, [], "partial", scope);
	const empty = await sealed(
		{ ...plan, cells: [nextCell] },
		[],
		"partial",
		scope,
	);
	const id = await sealed(plan, [], "partial", scope);
	const another = await sealed(plan, [], "partial", scope);
	const foreign = await sealed(plan, [], "partial", other);
	const { run } = await ok(await request("", plan, randomUUID(), scope), 201);
	const query = { ...historyQuery(id), limit: 1 };
	const { secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: scope,
		created_by_actor_id: writer,
		name: "history",
	});
	for (const auth of ["", `Bearer ${secret}`])
		expect((await history(query, scope, auth)).status).toBe(401);
	expect(
		(
			await history(query, scope, writerAuth, {
				origin: "https://unrelated.invalid",
			})
		).status,
	).toBe(403);
	expect(
		(
			await history(query, scope, writerAuth, {
				"x-glasshouse-project-id": other,
			})
		).status,
	).toBe(400);
	expect((await history(query, `${scope}&project_id=${scope}`)).status).toBe(
		400,
	);
	expect((await history(query, `${scope}&limit=1`)).status).toBe(400);
	expect(
		(await history({ ...query, padding: "x".repeat(1_048_576) }, scope)).status,
	).toBe(413);
	expect((await history(historyQuery(run.id), scope)).status).toBe(409);
	for (const baseline of [
		historyQuery(foreign).baseline,
		historyQuery(randomUUID()).baseline,
		{ run_id: id, arm: "Control" },
	]) {
		const res = await history({ ...query, baseline }, scope);
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({
			code: "NOT_FOUND",
			message: "Evidence unavailable",
		});
	}
	for (const change of [
		historyQuery(empty),
		historyQuery(legacy),
		{ metric: "Exact" },
		{ baseline: undefined },
		{ candidate_arm: undefined },
		{ build: null },
		{ project_id: scope },
		{ limit: 0 },
		{ limit: 5 },
		{ version: "history.v2" },
		{ cursor: "x".repeat(321) },
		{ cursor: "invalid" },
	])
		expect((await history({ ...query, ...change }, scope)).status).toBe(400);
	const first = await ok(await history(query, scope));
	expect(first.points[0].run_id).toBe(another);
	const next = { ...query, cursor: first.next_cursor };
	expect(next.cursor).toBeString();
	expect(next.cursor.length).toBeLessThanOrEqual(320);
	const canonical = await ok(
		await history(
			{
				...next,
				baseline: { ...query.baseline, run_id: id.toUpperCase() },
			},
			scope.toUpperCase(),
		),
	);
	expect(canonical.project_id).toBe(scope);
	expect(canonical.points[0].run_id).toBe(id);
	expect((await history(next, scope, adminAuth)).status).toBe(400);
	expect((await history(next, other)).status).toBe(400);
	for (const change of [
		{ metric: "latency" },
		{ candidate_arm: "Variant" },
		{ build: "b2" },
		{ limit: 2 },
		{ baseline: historyQuery(another).baseline },
		{ baseline: { run_id: id, arm: "variant" } },
	])
		expect((await history({ ...next, ...change }, scope)).status).toBe(400);
	const parts = JSON.parse(Buffer.from(next.cursor, "base64url").toString());
	for (const malformed of [
		[...parts, 0],
		parts.with(0, "history.v2"),
		parts.with(1, randomUUID()),
		parts.with(3, "2026-02-30T12:00:00.000Z"),
		parts.with(3, "0000-01-01T00:00:00.000Z"),
		parts.with(3, "2026-01-01T00:00:00Z"),
		parts.with(4, "not-a-uuid"),
	]) {
		const cursor = Buffer.from(JSON.stringify(malformed)).toString("base64url");
		expect((await history({ ...query, cursor }, scope)).status).toBe(400);
	}
	const db = await pool.connect();
	try {
		const anchor = { run_id: another, sealed_at: first.points[0].sealed_at };
		expect(
			(await sealWindow(db, [organization, scope], 1, anchor)).consumed,
		).toHaveLength(1);
		for (const run_id of [foreign, randomUUID(), run.id])
			expect(
				(await sealWindow(db, [organization, scope], 1, { ...anchor, run_id }))
					.consumed,
			).toEqual([]);
	} finally {
		db.release();
	}
}, 15000);

test("external history preserves sparse latest measurements and incompatible revision coverage", async () => {
	const scope = await historyProject();
	const plan = Array.from({ length: 7 }, (_, trial_index) => ({
		...nextCell,
		trial_index,
	}));
	const id = await sealed(
		{ manifest: declared, cells: plan.map((c) => ({ ...c, arm: "control" })) },
		[measured],
		"partial",
		scope,
	);
	const candidate = async (
		build: string,
		pins = {},
		attempts: unknown[] = [],
	) =>
		sealed(
			{
				manifest: { ...declared, arms: [{ arm: "variant", build }], ...pins },
				cells: plan,
			},
			attempts,
			"partial",
			scope,
		);
	const sparse = await candidate("v2", {}, [
		{ ...measured, ...nextCell, attempt_index: 7 },
		{
			...measured,
			...nextCell,
			attempt_index: 0,
			scores: [{ name: "exact", type: "boolean", value: true }],
		},
		{
			...measured,
			...plan[1],
			scores: [{ name: "exact", type: "boolean", value: true }],
		},
		{ ...measured, ...plan[2], scores: [measured.scores[2]] },
		...["failed", "unavailable", "excluded"].map((outcome, i) => ({
			...plan[i + 3],
			attempt_index: 0,
			outcome,
			scores: [],
		})),
	]);
	const absent = await candidate("v3");
	const mismatch = await candidate(
		"v4",
		{
			comparison: {
				...declaration,
				scorer_revision: "different",
				runner_revision: "other",
				corpus_revision: "changed",
			},
		},
		[{ ...measured, ...nextCell }],
	);
	const noMetric = await candidate(
		"v5",
		{
			definitions: declared.definitions.slice(1),
			comparison: { ...declaration, metrics: declaration.metrics.slice(1) },
		},
		[{ ...measured, ...nextCell, scores: measured.scores.slice(1) }],
	);
	const query = historyQuery(id);
	const page = await ok(await history(query, scope));
	expect(page.selector.limit).toBe(4);
	expect(page.baseline).toMatchObject({
		state: "sealed_partial",
		summary: { rate: 0 },
	});
	expect(page.points).toMatchObject([
		{
			run_id: noMetric,
			compatibility: "incompatible",
			reasons: ["definitions", "missing_metric", "metric_policy", "partial"],
			denominator: 0,
			omitted: 1,
			summary: null,
		},
		{
			run_id: mismatch,
			compatibility: "incompatible",
			reasons: [
				"runner_revision",
				"scorer_revision",
				"corpus_revision",
				"partial",
			],
			denominator: 1,
			coverage: { eligible: 1 },
			summary: null,
		},
		{
			run_id: absent,
			coverage: { missing: 7 },
			denominator: 0,
			summary: { rate: null },
		},
		{
			run_id: sparse,
			compatibility: "compatible",
			state: "sealed_partial",
			coverage: {
				planned: 7,
				observed: 6,
				eligible: 3,
				missing: 1,
				failed: 1,
				unavailable: 1,
				excluded: 1,
			},
			denominator: 2,
			distinct_items: 1,
			omitted: 1,
			summary: { true_count: 1, rate: 0.5, descriptive_wilson_95: null },
		},
	]);
	const numeric = await ok(
		await history({ ...query, metric: "latency" }, scope),
	);
	expect(numeric.metric).toEqual({
		...declaration.metrics[1],
		type: "numeric",
		unit: "ms",
	});
	expect(numeric.points[3]).toMatchObject({
		denominator: 1,
		omitted: 2,
		summary: { mean: 0, median: 0 },
	});
	const categories = await ok(
		await history({ ...query, metric: "class" }, scope),
	);
	expect(categories.points[3].denominator).toBe(2);
	expect(
		Object.values(categories.points[3].summary).every((v) => v === null),
	).toBe(true);
	const doc = await ok(
		await app.request("/openapi.json", {
			headers: { authorization: writerAuth! },
		}),
	);
	const op = doc.paths[`${root}/history`].post;
	const validate = new Ajv2020({
		strict: false,
		validateFormats: false,
	}).compile({
		...op.responses[200].content["application/json"].schema,
		components: doc.components,
	});
	for (const result of [page, numeric, categories]) {
		expect(validate(result)).toBe(true);
		expect(JSON.stringify(result)).not.toMatch(
			/"(?:manifest|items|trace|attempts|value|frequencies|retry_key|gate|approval|delta|[a-z_]+actor_id)":/,
		);
	}
	for (const table of [
		"evaluation_runs",
		"evaluation_gate_approvals",
		"experiments",
	])
		expect(
			(
				await pool.query(
					`SELECT count(*)::int AS n FROM ${table} WHERE project_id=$1`,
					[scope],
				)
			).rows[0].n,
		).toBe(0);
}, 15000);

test("external history follows seal ties through empty windows without build or arm fallback", async () => {
	const scope = await historyProject();
	const submit = async (pins: object) => {
		const { run } = await ok(
			await request(
				"",
				{ manifest: pins, cells: input.cells },
				randomUUID(),
				scope,
			),
			201,
		);
		return String(run.id);
	};
	const late = await submit(declared);
	const tie = [
		await submit(declared),
		await submit(declared),
		await submit(declared),
	]
		.sort()
		.reverse();
	const changed = await submit({
		...declared,
		arms: [manifest.arms[0], { arm: "variant", build: "B2" }],
	});
	const scenario = await submit({
		...declared,
		comparison: { ...declaration, scenario: "Support" },
	});
	const suite = await submit({
		...declared,
		comparison: { ...declaration, suite: "Routing" },
	});
	const legacy = await submit(manifest);
	const base = await submit(declared);
	await submit(declared); // Still uploading.
	const order = [late, ...tie, scenario, suite, legacy, changed, base];
	for (const [i, id] of order.entries()) {
		const time = new Date(
			Date.UTC(2030, 0, 1, 0, 0, 0, 999 - (i >= 1 && i <= 3 ? 1 : i)),
		);
		await pool.query(
			`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode,sealed_at)
 VALUES ($1,$2,$3,$4,$5,'partial',$6)`,
			[organization, scope, id, writer, randomUUID(), time],
		);
	}
	for (const [filters, expected] of [
		[{}, [late, ...tie, changed, base]],
		[{ build: "b2" }, [late, ...tie, base]],
		[{ build: "B2" }, [changed]],
		[{ build: "absent" }, []],
		[{ candidate_arm: "Variant" }, []],
		[{ candidate_arm: "control" }, [late, ...tie, changed]],
	] as const) {
		const query = { ...historyQuery(base), limit: 2, ...filters };
		let cursor: string | undefined;
		const seen: string[] = [];
		for (let i = 0; i < order.length; i += query.limit) {
			const page = await ok(await history({ ...query, cursor }, scope));
			const window = order.slice(i, i + query.limit);
			expect(page.scanned_seals).toBe(window.length);
			expect(page.selector.build).toBe(
				"build" in filters ? filters.build : null,
			);
			const ids = page.points.map((p: { run_id: string }) => p.run_id);
			expect(ids).toEqual(
				window.filter((id) => new Set<string>(expected).has(id)),
			);
			seen.push(...ids);
			if (i + query.limit < order.length) {
				expect(page.next_cursor).toBeString();
				const position = JSON.parse(
					Buffer.from(page.next_cursor, "base64url").toString(),
				);
				expect(position[4]).toBe(window.at(-1));
				cursor = page.next_cursor;
			} else expect(page.next_cursor).toBeNull();
		}
		expect(seen).toEqual([...expected]);
	}
}, 15000);

// Replay the actual parameterized reads, not an approximation of the SQL or
// a forced planner configuration. Record only aggregate, payload-free counters.
type Read = { sql: string; values: unknown[]; rows: number };
type Node = {
	"Node Type": string;
	"Index Name"?: string;
	"Index Cond"?: string;
	"Relation Name"?: string;
	"Actual Rows": number;
	"Actual Loops": number;
	"Heap Fetches"?: number;
	Plans?: Node[];
};
async function explain({ sql, values }: Read, event = "history.plan") {
	const { rows } = await pool.query(
		`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`,
		values,
	);
	const plan = rows[0]["QUERY PLAN"][0];
	function flatten(node: Node): Node[] {
		return [node, ...(node.Plans ?? []).flatMap(flatten)];
	}
	const nodes = flatten(plan.Plan);
	console.info(
		event,
		JSON.stringify({
			ms: plan["Execution Time"],
			hits: plan.Plan["Shared Hit Blocks"],
			reads: plan.Plan["Shared Read Blocks"],
			scans: nodes
				.filter((n) => n["Relation Name"] || n["Index Name"])
				.map((n) => ({
					kind: n["Node Type"],
					relation: n["Relation Name"],
					index: n["Index Name"],
					rows: n["Actual Rows"],
					loops: n["Actual Loops"],
					heap: n["Heap Fetches"],
				})),
		}),
	);
	return nodes;
}

async function measuredHistory(query: object, scope: string) {
	const postgres = spyOn(Client.prototype, "query");
	const clickhouse = spyOn(ch(), "query");
	try {
		const start = performance.now();
		const response = await history(query, scope);
		const bytes = (await response.clone().arrayBuffer()).byteLength;
		const elapsed = performance.now() - start;
		const page = await ok(response);
		expect(bytes).toBeLessThanOrEqual(256 * 1024);
		expect(clickhouse).not.toHaveBeenCalled();
		const reads: Read[] = [];
		for (const [i, args] of postgres.mock.calls.entries()) {
			const [sql, values] = args;
			if (typeof sql !== "string") continue;
			expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/i);
			if (!sql.includes("external_evaluation_")) continue;
			const result = (await postgres.mock.results[i]!.value) as {
				rowCount: number;
			};
			reads.push({ sql, values, rows: result.rowCount });
		}
		console.info(
			"history.bounds",
			JSON.stringify({ bytes, elapsed, rows: reads.map((r) => r.rows) }),
		);
		expect(reads).toHaveLength(3);
		return { page, reads };
	} finally {
		postgres.mockRestore();
		clickhouse.mockRestore();
	}
}

test("external history uses indexed keysets and one bounded batch for 50000 cells", async () => {
	const scope = await historyProject();
	const tenant = [organization, scope];
	// Older unrelated seals with eight attempts per cell, then the baseline,
	// an eligible lookahead and four full-size candidate plans.
	const ids = Array.from({ length: 6 }, () => randomUUID());
	const plans = ids.map((id, i) => ({
		id,
		manifest: {
			...declared,
			arms: [{ arm: "control", build: `revision-${i}` }],
		},
	}));
	await pool.query(
		`INSERT INTO external_evaluation_runs(organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
 SELECT $1,$2,$3,i::text,$4,1 FROM generate_series(1,2048) i`,
		[...tenant, writer, JSON.stringify(manifest)],
	);
	await pool.query(
		`INSERT INTO external_evaluation_runs(id,organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned)
 SELECT (p->>'id')::uuid,$1,$2,$3,(2048+i)::text,p->'manifest',10000
 FROM jsonb_array_elements($4) WITH ORDINALITY AS plans(p,i)`,
		[...tenant, writer, JSON.stringify(plans)],
	);
	await pool.query("ANALYZE external_evaluation_runs");
	await pool.query(
		`INSERT INTO external_evaluation_cells
 SELECT organization_id,project_id,id,i,'control','case-1',i-1 FROM external_evaluation_runs
 CROSS JOIN LATERAL generate_series(1,planned) i
 WHERE organization_id=$1 AND project_id=$2`,
		tenant,
	);
	await pool.query(
		`INSERT INTO external_evaluation_batches(organization_id,project_id,run_id,reported_by_actor_id,retry_key)
 SELECT organization_id,project_id,id,reported_by_actor_id,retry_key FROM external_evaluation_runs
 WHERE organization_id=$1 AND project_id=$2`,
		tenant,
	);
	await pool.query(
		`INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores)
 SELECT organization_id,project_id,run_id,1,id,i+1,i,'failed','[]' FROM external_evaluation_batches CROSS JOIN generate_series(0,7) i
 WHERE organization_id=$1 AND project_id=$2 AND NOT (run_id=ANY($3::uuid[]))`,
		[...tenant, ids],
	);
	await pool.query(
		`INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores)
 SELECT organization_id,project_id,run_id,i,id,i,0,'measured',$4 FROM external_evaluation_batches CROSS JOIN generate_series(1,100) i
 WHERE organization_id=$1 AND project_id=$2 AND run_id=ANY($3::uuid[])`,
		[...tenant, ids, JSON.stringify(measured.scores)],
	);
	await pool.query(
		`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode,sealed_at)
 SELECT organization_id,project_id,id,reported_by_actor_id,retry_key,CASE WHEN planned=1 THEN 'complete' ELSE 'partial' END,
 now() + retry_key::int * interval '1 millisecond' FROM external_evaluation_runs
 WHERE organization_id=$1 AND project_id=$2`,
		tenant,
	);
	await pool.query(
		"ANALYZE external_evaluation_runs, external_evaluation_seals, external_evaluation_cells, external_evaluation_attempts",
	);
	const query = { ...historyQuery(ids[0]!), candidate_arm: "control" };
	const { page, reads } = await measuredHistory(query, scope);
	expect(reads.map((r) => r.rows)).toEqual([5, 5, 50000]);
	expect(page.scanned_seals).toBe(4);
	expect(page.points.map((p: { run_id: string }) => p.run_id)).toEqual(
		ids.slice(2).reverse(),
	);
	for (const side of [page.baseline, ...page.points])
		expect(side).toMatchObject({
			coverage: { planned: 10000, missing: 9900 },
			denominator: 100,
			summary: { rate: 0 },
		});
	expect(reads[1]!.values[2]).not.toContain(ids[1]);
	expect(reads[2]!.values[2]).not.toContain(ids[1]);
	const next = await measuredHistory(
		{ ...query, limit: 4, cursor: page.next_cursor },
		scope,
	);
	expect(next.page.points.map((p: { run_id: string }) => p.run_id)).toEqual([
		ids[1],
	]);
	expect(next.reads[2]!.rows).toBe(20000);
	const miss = await measuredHistory({ ...query, build: "none" }, scope);
	expect(miss.page.points).toEqual([]);
	expect(miss.page.next_cursor).toBeString();
	expect(miss.reads[2]!.rows).toBe(10000);
	const deep = (
		await pool.query(
			`SELECT sealed_at,run_id FROM external_evaluation_seals
 WHERE organization_id=$1 AND project_id=$2 ORDER BY sealed_at DESC,run_id DESC OFFSET 1500 LIMIT 1`,
			tenant,
		)
	).rows[0];
	const seek = next.reads[0]!;
	for (const window of [
		reads[0]!,
		{ ...seek, values: [...tenant, 5, deep.sealed_at, deep.run_id] },
	]) {
		const nodes = await explain(window);
		const timeline = nodes.find(
			(n) =>
				n["Index Name"] === "external_evaluation_history" &&
				n["Actual Rows"] === 5,
		);
		expect(timeline).toBeDefined();
		expect(timeline!["Actual Loops"]).toBe(1);
		if (window.values[3])
			expect(timeline!["Index Cond"]).toContain("ROW(sealed_at, run_id)");
	}
	await explain(reads[1]!);
	const batch = await explain(reads[2]!);
	expect(batch.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);
	const cells = batch.find(
		(n) => n["Relation Name"] === "external_evaluation_cells",
	);
	const latest = batch.find(
		(n) => n["Index Name"] === "external_evaluation_latest",
	);
	for (const probe of [cells, latest]) {
		for (const column of ["organization_id", "project_id", "run_id"])
			expect(probe?.["Index Cond"]).toContain(column);
	}
	expect(cells?.["Index Cond"]).toContain("arm");
	expect(cells?.["Actual Loops"]).toBe(5);
	expect(cells?.["Actual Rows"]).toBe(10000);
	expect(latest?.["Index Cond"]).toContain("position");
	expect(latest?.["Actual Loops"]).toBe(50000);
	expect(latest?.["Actual Rows"]).toBeLessThanOrEqual(1);
}, 120000);

test("external revision status seeks one key for exact hits, misses and repeated builds", async () => {
	const scope = await historyProject();
	const tenant = [organization, scope];
	const { rows } = await pool.query(
		`INSERT INTO external_evaluation_runs
	 (organization_id,project_id,reported_by_actor_id,retry_key,manifest,planned,created_at)
	 SELECT $1,$2,$3,i::text,jsonb_set($4::jsonb,'{arms,1,build}',to_jsonb(CASE WHEN i<=2048 THEN 'repeat' ELSE 'b-'||i END)),
	 1,'2026-01-01'::timestamptz+i*interval '1 millisecond' FROM generate_series(1,4096) i RETURNING id,retry_key`,
		[...tenant, writer, declared],
	);
	expect(rows).toHaveLength(4096);
	await pool.query(
		`INSERT INTO external_evaluation_cells
	 SELECT organization_id,project_id,id,1,'variant','case-1',0 FROM external_evaluation_runs WHERE organization_id=$1 AND project_id=$2`,
		tenant,
	);
	await pool.query(
		`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode)
	 SELECT organization_id,project_id,id,reported_by_actor_id,retry_key,'partial' FROM external_evaluation_runs WHERE organization_id=$1 AND project_id=$2`,
		tenant,
	);
	const tables =
		"external_evaluation_revision_keys, external_evaluation_cells, external_evaluation_seals";
	for (const maintenance of ["ANALYZE", "VACUUM (ANALYZE)"]) {
		await pool.query(`${maintenance} ${tables}`);
		for (const [build, key] of [
			["b-3200", "3200"],
			["missing", null],
			["repeat", "2048"],
		] as const) {
			const postgres = spyOn(Client.prototype, "query");
			const clickhouse = spyOn(ch(), "query");
			let read: Read;
			try {
				const result = await ok(await status({ ...revision, build }, scope));
				expect(result.status).toBe(key ? "sealed_partial" : "no_match");
				if (key)
					expect(result.run).toMatchObject({
						run_id: rows.find((r) => r.retry_key === key).id,
						arm_planned: true,
					});
				else expect(result.run).toBeNull();
				expect(clickhouse).not.toHaveBeenCalled();
				const reads: Read[] = [];
				for (const [i, [sql, values]] of postgres.mock.calls.entries()) {
					if (typeof sql !== "string") continue;
					expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/i);
					if (!sql.includes("external_evaluation_")) continue;
					expect(sql).not.toMatch(
						/manifest|external_evaluation_(runs|attempts|batches)/,
					);
					const result = (await postgres.mock.results[i]!.value) as {
						rowCount: number;
					};
					reads.push({ sql, values, rows: result.rowCount });
				}
				expect(reads).toHaveLength(1);
				read = reads[0]!;
				expect(read.values).toEqual([
					...tenant,
					selector.suite,
					selector.scenario,
					selector.arm,
					build,
				]);
				expect(read.rows).toBe(key ? 1 : 0);
			} finally {
				postgres.mockRestore();
				clickhouse.mockRestore();
			}
			const nodes = await explain(
				read,
				`revision.plan ${maintenance} ${build}`,
			);
			expect(nodes.some((n) => /Seq Scan|Sort/.test(n["Node Type"]))).toBe(
				false,
			);
			const seek = nodes.find(
				(n) => n["Index Name"] === "external_evaluation_revision_lookup",
			);
			expect(seek?.["Actual Loops"]).toBe(1);
			expect(seek?.["Actual Rows"]).toBe(read.rows);
			for (const column of [
				"organization_id",
				"project_id",
				"suite",
				"scenario",
				"arm",
				"build",
			])
				expect(seek?.["Index Cond"]).toContain(column);
			for (const table of ["cells", "seals"]) {
				const probe = nodes.find(
					(n) => n["Relation Name"] === `external_evaluation_${table}`,
				);
				expect(probe?.["Actual Loops"]).toBe(read.rows);
				expect(probe?.["Actual Rows"]).toBe(read.rows);
				for (const column of ["organization_id", "project_id", "run_id"])
					expect(probe?.["Index Cond"]).toContain(column);
			}
		}
	}
}, 60000);
