import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runner } from "node-pg-migrate";
import { type ClickHouseClient, createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate";
import { ch, closeClickHouseClient } from "../../src/db/clickhouse";
import { migrate } from "../../src/db/migrate";
import { createOtlpCredential } from "../../src/db/otlp-credentials";
import { pgPool, authenticationPool } from "../../src/db/postgres";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores";

const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const organization = randomUUID(),
	project = randomUUID(),
	other = randomUUID();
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
];
const original = new Map(keys.map((key) => [key, process.env[key]]));
let admin: Pool, clickAdmin: ClickHouseClient, pool: Pool, writer: string;
let pgCreated = false,
	chCreated = false;
let app: ReturnType<typeof import("../../src/index").createApiApp>;

beforeAll(async () => {
	const config = otlpDisposableDatastores(process.env, database);
	admin = new Pool({ connectionString: config.postgresAdminUrl });
	await admin.query(`CREATE DATABASE ${database}`);
	pgCreated = true;
	clickAdmin = createClient(config.clickhouseAdminOptions);
	await clickAdmin.command({ query: `CREATE DATABASE ${database}` });
	chCreated = true;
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
	app = createApiApp();
}, 60000);

afterAll(async () => {
	try {
		await closeClickHouseClient();
		await pool?.end();
		if (app) await authenticationPool().end();
	} finally {
		try {
			if (chCreated)
				await clickAdmin.command({ query: `DROP DATABASE ${database} SYNC` });
		} finally {
			if (pgCreated)
				await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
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
	await ch().command({
		query:
			"ALTER TABLE traces DELETE WHERE organization_id={org:String} AND project_id={project:String} SETTINGS mutations_sync=1",
		query_params: { org: organization, project },
	});
	expect(await read()).toBeNull();
	expect((await ok(await request(`/${id}`))).coverage.eligible).toBe(2);
	expect(
		(await ok(await request(`/${id}/attempts/batch`, payload, key)))
			.attempt_ids,
	).toEqual(receipt.attempt_ids);
}, 15000);

test("external fresh and populated 90063 upgrade apply and replay through the production ledger", async () => {
	const assertions = await readFile(
		resolve(
			import.meta.dir,
			"../../../../infra/scripts/test-db-migrations-90066.assert.sql",
		),
		"utf8",
	);
	await pool.query(assertions);
	await migrate();
	const db = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
	const config = otlpDisposableDatastores(process.env, db);
	await admin.query(`CREATE DATABASE ${db}`);
	const upgrade = new Pool({ connectionString: config.postgresUrl });
	try {
		const dir = resolve(import.meta.dir, "../../../../infra/db/migrations");
		await runner({
			databaseUrl: config.postgresUrl,
			dir,
			direction: "up",
			migrationsTable: "pgmigrations",
			migrationLoaderStrategies: [{ extensions: [".sql"], loader: "sql" }],
			count: (await readdir(dir)).filter(
				(f) => f.endsWith(".sql") && Number(f.split("_")[0]) <= 90063,
			).length,
			singleTransaction: true,
			log: () => {},
		});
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
			const child = Bun.spawn(["bun", "--no-env-file", "run", "db:migrate"], {
				cwd: resolve(import.meta.dir, "../.."),
				env: {
					...process.env,
					DATABASE_URL: config.postgresUrl,
					GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
					GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: "admin",
				},
				stdout: "ignore",
				stderr: "ignore",
			});
			expect(await child.exited).toBe(0);
			expect(
				(
					await upgrade.query(
						"SELECT count(*)::int AS n FROM pgmigrations WHERE name='90066_external_evaluation_runs'",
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
		await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);
	}
}, 60000);

async function waitForLocks(n: number) {
	for (let i = 0; i < 150; i++) {
		const waits = await pool.query(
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
		const blocker = await pool.connect();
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
			const waiting = [request(`/${id}`), append()];
			await waitForLocks(2);
			await blocker.query("COMMIT");
			for (const pending of waiting) expect((await pending).status).toBe(404);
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

test("external Project deletion clears private evidence and preserves the other scope and lifecycle audit", async () => {
	const key = randomUUID();
	const make = async (scope: string) => {
		const {
			run: { id },
		} = await ok(await request("", input, key, scope), 201);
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
	for (const table of ["runs", "cells", "batches", "attempts", "seals"]) {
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
