import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization.js";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate.js";
import { ch, closeClickHouseClient } from "../../src/db/clickhouse.js";
import { LocalCredentialStore } from "../../src/db/local-credentials.js";
import {
	LocalSessionStore,
	SESSION_COOKIE,
} from "../../src/db/local-sessions.js";
import { createOtlpCredential } from "../../src/db/otlp-credentials.js";
import { ErrorEnvelope } from "../../src/schemas/common.js";
import { migrate } from "../../src/db/migrate.js";
import { authenticationPool, pgPool } from "../../src/db/postgres.js";
import { durableActorId } from "../../src/middleware/auth.js";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores.js";

const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const original = { ...process.env };
const config = otlpDisposableDatastores(original, database);
const admin = new Pool({ connectionString: config.postgresAdminUrl });
const clickAdmin = createClient(config.clickhouseAdminOptions);
let createdPg = false;
let createdCh = false;
let pool: Pool;
let app: ReturnType<typeof import("../../src/index.js").createApiApp>;
const organization = randomUUID();
const project = randomUUID();
const neighbor = randomUUID();
const foreignProject = randomUUID();
const owner = {
	username: "usage-owner",
	password: randomUUID(),
	organization_id: organization,
};
const reader = { ...owner, username: "usage-reader", password: randomUUID() };
const outsider = {
	...owner,
	username: "usage-outsider",
	password: randomUUID(),
	organization_id: randomUUID(),
};
const actor = durableActorId(reader.username);
const retiring = {
	...reader,
	username: "usage-retiring",
	password: randomUUID(),
};
const basic = (user: typeof owner) => ({
	authorization: `Basic ${Buffer.from(`${user.username}:${user.password}`).toString("base64")}`,
});
const grant =
	"INSERT INTO organization_actor_roles (organization_id,actor_id,role) VALUES ($1,$2,'read_only')";
const filters = {
	project_id: project.toUpperCase(),
	"filter[session_id]": "Case+A",
	"filter[time.from]": "2023-11-14T22:13:20.000Z",
	"filter[time.to]": "2023-11-14 22:13:20",
};
const path = `/v1/session-usage?${new URLSearchParams(filters)}`;
const get = (
	url = path,
	headers: Record<string, string> = basic(reader),
	signal?: AbortSignal,
) => app.request(url, { headers, signal });

beforeAll(async () => {
	await admin.query(`CREATE DATABASE ${database}`);
	createdPg = true;
	await clickAdmin.command({ query: `CREATE DATABASE ${database}` });
	createdCh = true;
	await migrate({ DATABASE_URL: config.postgresUrl });
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
	delete process.env.VALKEY_PUBSUB_URL;
	Object.assign(process.env, {
		DATABASE_URL: config.postgresUrl,
		CLICKHOUSE_URL: config.clickhouseOptions.url,
		CLICKHOUSE_USER: config.clickhouseOptions.username,
		CLICKHOUSE_PASSWORD: config.clickhouseOptions.password,
		CLICKHOUSE_DB: database,
		GLASSHOUSE_BASIC_AUTH_CREDENTIALS: JSON.stringify([
			owner,
			reader,
			retiring,
			outsider,
		]),
		GLASSHOUSE_DEFAULT_ORGANIZATION_ID: organization,
	});
	pool = pgPool();
	expect((await pool.query("SELECT current_database() AS db")).rows[0].db).toBe(
		database,
	);
	const db = await ch().query({
		query: "SELECT currentDatabase() AS db",
		format: "JSONEachRow",
	});
	expect((await db.json<{ db: string }>())[0]?.db).toBe(database);
	for (const ids of [
		[organization, neighbor],
		[outsider.organization_id, foreignProject],
	])
		await pool.query(
			`WITH o AS (INSERT INTO organizations (id,name,slug,default_project_id) VALUES ($1,'Usage',$1::uuid::text,$2) RETURNING id)
		INSERT INTO projects (id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM o`,
			ids,
		);
	await pool.query(
		"INSERT INTO projects (id,organization_id,name,slug) VALUES ($1,$2,'Usage','usage')",
		[project, organization],
	);
	await bootstrapAuthorization({
		...process.env,
		GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
		GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: owner.username,
	});
	await pool.query(grant, [organization, actor]);
	await pool.query(grant, [organization, durableActorId(retiring.username)]);
	await pool.query(grant, [
		outsider.organization_id,
		durableActorId(outsider.username),
	]);
	const { createApiApp } = await import("../../src/index.js");
	app = createApiApp();
	await seed();
}, 60_000);

afterAll(async () => {
	try {
		await closeClickHouseClient();
		await pool?.end();
		if (app) await authenticationPool().end();
		if (createdCh)
			await clickAdmin.command({ query: `DROP DATABASE ${database} SYNC` });
	} finally {
		try {
			if (createdPg) await admin.query(`DROP DATABASE ${database}`);
		} finally {
			await clickAdmin.close();
			await admin.end();
			for (const key of Object.keys(process.env))
				if (!(key in original)) delete process.env[key];
			Object.assign(process.env, original);
		}
	}
});

async function seed() {
	const span = (input: number) => ({
		traceId: "a".repeat(32),
		spanId: "b".repeat(16),
		kind: 3,
		name: "private",
		startTimeUnixNano: "1700000000000999999",
		endTimeUnixNano: "1700000000001000001",
		attributes: [
			{
				key: "session.id",
				value: { stringValue: filters["filter[session_id]"] },
			},
			{ key: "openinference.span.kind", value: { stringValue: "LLM" } },
			{ key: "llm.token_count.prompt", value: { intValue: input } },
			{ key: "llm.token_count.completion", value: { intValue: 0 } },
		],
	});
	for (const [id, count] of [
		[project, 7],
		[neighbor, 99],
	] as const) {
		const response = await app.request("/v1/traces", {
			method: "POST",
			headers: {
				...basic(owner),
				"content-type": "application/json",
				"x-glasshouse-project-id": id,
			},
			body: JSON.stringify({
				resourceSpans: [{ scopeSpans: [{ spans: [span(count)] }] }],
			}),
		});
		expect(response.status).toBe(200);
	}
}

test("mounted session usage returns only retained, attested evidence to a read-only Actor", async () => {
	const probe = await get(`/v1/traces?project_id=${project}`);
	expect(probe.status).toBe(200);
	await probe.text();
	const response = await get();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("private, no-store");
	const { SessionUsage } = await import("../../src/schemas/session-usage.js");
	const text = await response.text();
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
	const body = SessionUsage.parse(JSON.parse(text));
	const absent = {
		eligible: 1,
		contributing: 0,
		ambiguous: 0,
		absent: 1,
		invalid: 0,
		conflict: 0,
		duplicate: 0,
		reported_sum: null,
	};
	const reported = { ...absent, absent: 0, contributing: 1 };
	expect(body).toEqual({
		schema_version: 1,
		attribution_policy_version: 1,
		source: "trace_derived",
		scope: "retained_session_window",
		read_started_at: expect.any(String),
		status: "available",
		observations: 1,
		excluded: 0,
		unknown: 0,
		unproven: 0,
		eligible: 1,
		ambiguous: 0,
		contributing: 1,
		input_tokens: { ...reported, reported_sum: "7" },
		output_tokens: { ...reported, reported_sum: "0" },
		total_tokens: absent,
		cache_read_input_tokens: absent,
		cache_write_input_tokens: absent,
		reasoning_tokens: absent,
	});
	const empty = await get(path.replace("Case%2BA", "case%2BA"));
	expect(empty.status).toBe(200);
	expect(SessionUsage.parse(await empty.json())).toMatchObject({
		status: "no_measurement",
		observations: 0,
		contributing: 0,
		input_tokens: { reported_sum: null },
	});
	expect(
		(await get(path.replace("2023-11-14+22", "2023-11-21+22"))).status,
	).toBe(200);
});

const codes = {
	400: "BAD_REQUEST",
	401: "UNAUTHORIZED",
	404: "NOT_FOUND",
	413: "PAYLOAD_TOO_LARGE",
	500: "INTERNAL",
	503: "SERVICE_UNAVAILABLE",
	504: "GATEWAY_TIMEOUT",
};
async function failure(
	response: Response,
	status: keyof typeof codes,
	reason?: string,
) {
	expect(response.status).toBe(status);
	expect(response.headers.get("cache-control")).toBe("private, no-store");
	const body = await response.json();
	expect(body).toEqual(ErrorEnvelope.parse(body));
	expect(body).toEqual({
		code: codes[status],
		message: expect.any(String),
		...(reason && { details: { status: "unavailable", reason } }),
	});
	expect(JSON.stringify(body)).not.toMatch(
		/Case|private|SELECT|diagnostic|gh_ing|glasshouse_session/,
	);
}

test("invalid, missing, repeated and alternate selectors cannot dispatch", async () => {
	const exec = spyOn(ch(), "exec");
	try {
		for (const [key, value] of Object.entries(filters)) {
			const query = new URLSearchParams(filters);
			query.delete(key);
			await failure(await get(`/v1/session-usage?${query}`), 400);
			for (const replacement of [value, "", randomUUID()]) {
				await failure(
					await get(`${path}&${key}=${encodeURIComponent(replacement)}`),
					400,
				);
			}
		}
		for (const extra of [
			"limit=1",
			"offset=1",
			"cursor=a",
			"filter[env]=test",
			"session_id=Case%2BA",
			"filter[session.id]=a",
			`filter[project_id]=${project}`,
			`%70roject_id=${project}`,
			`organization_id=${organization}`,
			"__proto__=x",
			"filter%5Bsession%5Fid%5D=Case%2BA",
		]) {
			await failure(await get(`${path}&${extra}`), 400);
		}
		for (const value of [
			"",
			"Case+A",
			"%00",
			"%20",
			"%2a",
			"a".repeat(129),
			"%ZZ",
			"%252B",
		])
			await failure(await get(path.replace("Case%2BA", value)), 400);
		for (const value of [
			project.replaceAll("-", ""),
			`%20${project}`,
			`${project}%20`,
			"not-a-uuid",
		])
			await failure(await get(path.replace(filters.project_id, value)), 400);
		for (const value of [
			"2023-11-21T22:13:20.001Z",
			"2023-11-14T22:13:19.999Z",
			"2023-11-14T22:13:20.0000Z",
			"2023-11-14T22:13:20+00:00",
			"2023-11-31T00:00:00Z",
			"2300-01-01T00:00:00Z",
		])
			await failure(
				await get(
					`/v1/session-usage?${new URLSearchParams({ ...filters, "filter[time.to]": value })}`,
				),
				400,
			);
		await failure(
			await get(path.replace("project_id=", "filter[project_id]=")),
			400,
		);
		await failure(await get(`${path}&filter[project_id]=${neighbor}`), 404);
		await failure(
			await get(path, {
				...basic(reader),
				"x-glasshouse-project-id": neighbor,
			}),
			400,
		);
		expect(exec).not.toHaveBeenCalled();
	} finally {
		exec.mockRestore();
	}
});

async function blocked(
	event: string,
	pattern: string,
	participant: number,
	readerFirst = false,
) {
	const until = performance.now() + 800;
	do {
		const { rows } = await pool.query<{ waiter: number; blocker: number }>(
			`SELECT w.pid waiter, b.pid blocker FROM pg_stat_activity w
			JOIN pg_stat_activity b ON b.pid=ANY(pg_blocking_pids(w.pid)) AND w.datid=b.datid
			WHERE w.datname=current_database() AND w.wait_event_type='Lock' AND w.query LIKE $1
			AND (CASE WHEN $3 THEN w.pid ELSE b.pid END)=$2 AND b.state='idle in transaction'`,
			[pattern, participant, readerFirst],
		);
		if (rows.length === 1) {
			const edge = rows[0]!;
			expect(edge.waiter).not.toBe(edge.blocker);
			process.stdout.write(
				`pg_blocking_pids ${event} waiter=${edge.waiter} blocker=${edge.blocker}\n`,
			);
			return;
		}
		await Bun.sleep(5);
	} while (performance.now() < until);
	throw new Error(`No observed PostgreSQL wait: ${event}`);
}

const changes = {
	archive: {
		sql: "UPDATE projects SET status='archived' WHERE organization_id=$1 AND id=$2",
		args: [organization, project],
		wait: "SELECT p.id FROM projects p%FOR UPDATE OF p",
		undo: "UPDATE projects SET status='active' WHERE organization_id=$1 AND id=$2",
	},
	revoke: {
		sql: "DELETE FROM organization_actor_roles WHERE organization_id=$1 AND actor_id=$2",
		args: [organization, actor],
		wait: "SELECT actor_id FROM organization_actor_roles%FOR UPDATE",
		undo: grant,
	},
};

for (const [name, change] of Object.entries(changes)) {
	test(`session usage ${name} first: admitted read waits, then denies without dispatch`, async () => {
		const client = await pool.connect();
		const exec = spyOn(ch(), "exec");
		let committed = false;
		try {
			await client.query("BEGIN");
			const pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0]
				.pid;
			expect((await client.query(change.sql, change.args)).rowCount).toBe(1);
			const pending = get();
			await blocked(`${name}-first`, change.wait, pid);
			await client.query("COMMIT");
			committed = true;
			await failure(await pending, 404);
			expect(exec).not.toHaveBeenCalled();
		} finally {
			exec.mockRestore();
			client.release(!committed);
			if (committed) await pool.query(change.undo, change.args);
		}
	});

	test(`session usage read first: ${name} waits through real ClickHouse settlement`, async () => {
		const client = await pool.connect();
		const real = ch().exec.bind(ch());
		let mutation: Promise<unknown> | undefined;
		let settled = false;
		let dispatchToEndMs: number | undefined;
		let observationError: unknown;
		const pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0].pid;
		// Interpose only at the driver's dispatch. Both PG transactions and the query are real.
		const exec = spyOn(ch(), "exec").mockImplementationOnce(async (options) => {
			mutation = client.query(change.sql, change.args).then((result) => {
				settled = true;
				return result;
			});
			try {
				await blocked(`read-before-${name}`, change.sql, pid, true);
				const dispatch = performance.now();
				const result = await real(options);
				result.stream.once("end", () => {
					dispatchToEndMs = performance.now() - dispatch;
					if (settled)
						observationError = new Error(
							"Mutation committed before end of read",
						);
				});
				await blocked(`body-before-${name}`, change.sql, pid, true).catch(
					(error) => {
						observationError = error;
					},
				);
				return result;
			} catch (error) {
				observationError = error;
				throw error;
			}
		});
		try {
			const start = performance.now();
			const result = await get();
			await mutation;
			if (observationError) throw observationError;
			expect(dispatchToEndMs).toBeDefined();
			expect(settled).toBe(true);
			expect(result.status).toBe(200);
			expect(await result.json()).toMatchObject({
				status: "available",
				input_tokens: { reported_sum: "7" },
			});
			process.stdout.write(
				`fence read-before-${name} dispatch_to_body_end_ms=${Math.round(dispatchToEndMs!)} request_and_mutation_ms=${Math.round(performance.now() - start)}\n`,
			);
			await failure(await get(), 404);
			expect(exec).toHaveBeenCalledTimes(1);
		} finally {
			exec.mockRestore();
			client.release();
			if (settled) await pool.query(change.undo, change.args);
		}
	});
}

test("a Basic identity unlinked during the Project wait cannot dispatch", async () => {
	const headers = basic(retiring);
	expect((await get(path, headers)).status).toBe(200);
	const client = await pool.connect();
	const exec = spyOn(ch(), "exec");
	try {
		await client.query("BEGIN");
		const pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0].pid;
		await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [
			project,
		]);
		const pending = get(path, headers);
		await blocked("identity-revoke-first", changes.archive.wait, pid);
		const unlink = await client.query(
			"DELETE FROM actor_identities WHERE organization_id=$1 AND actor_id=$2 AND provider_namespace='basic:v1'",
			[organization, durableActorId(retiring.username)],
		);
		expect(unlink.rowCount).toBe(1);
		await client.query("COMMIT");
		await failure(await pending, 401);
		await failure(await get(path, headers), 401);
		expect(exec).not.toHaveBeenCalled();
	} finally {
		exec.mockRestore();
		client.release(true);
	}
});

test("session usage Project lock timeout is resource exhaustion, not lost authority", async () => {
	const client = await pool.connect();
	const exec = spyOn(ch(), "exec");
	try {
		await client.query("BEGIN");
		const pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0].pid;
		await client.query(changes.archive.sql, changes.archive.args);
		const start = performance.now();
		const pending = get();
		await blocked("lock-timeout", changes.archive.wait, pid);
		await failure(await pending, 503, "resource_exhausted");
		const elapsed = performance.now() - start;
		expect(elapsed).toBeGreaterThanOrEqual(950);
		expect(elapsed).toBeLessThan(3000);
		process.stdout.write(
			`fence lock-timeout request_ms=${Math.round(elapsed)}\n`,
		);
		expect(exec).not.toHaveBeenCalled();
	} finally {
		exec.mockRestore();
		await client.query("ROLLBACK");
		client.release();
	}
	expect((await get()).status).toBe(200);
});

test("a valid cookie wins, then a committed session revoke defeats the waiting auth fence", async () => {
	const credentials = new LocalCredentialStore(pool, organization);
	const username = "usage-local";
	const password = randomUUID();
	const account = await credentials.provision(
		{ organizationId: organization, actorId: durableActorId(owner.username) },
		{ username, role: "read_only" },
	);
	await credentials.enroll(account.token, password);
	const sessions = new LocalSessionStore(pool, organization);
	const session = await sessions.login(username, password);
	if (!session) throw new Error("Synthetic login failed");
	const headers = {
		cookie: `${SESSION_COOKIE}=${session.token}`,
		...basic(outsider),
	};
	expect((await get(path, headers)).status).toBe(200);
	const client = await pool.connect();
	const exec = spyOn(ch(), "exec");
	try {
		await client.query("BEGIN");
		const pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0].pid;
		expect(
			(
				await client.query(
					"UPDATE local_sessions SET revoked_at=clock_timestamp() WHERE organization_id=$1 AND actor_id=$2",
					[organization, account.actorId],
				)
			).rowCount,
		).toBe(1);
		const pending = get(path, headers);
		await blocked(
			"session-revoke-first",
			"SELECT session.id FROM local_sessions session%FOR SHARE OF session",
			pid,
		);
		await client.query("COMMIT");
		await failure(await pending, 401);
		await failure(await get(path, { ...headers, ...basic(owner) }), 401);
		expect(exec).not.toHaveBeenCalled();
	} finally {
		exec.mockRestore();
		client.release(true);
	}
}, 15000);

test("cancellation during Project acquisition cannot dispatch after the lock clears", async () => {
	const caller = new AbortController();
	const client = await pool.connect();
	const exec = spyOn(ch(), "exec");
	try {
		await client.query("BEGIN");
		const pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0].pid;
		await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [
			project,
		]);
		const pending = get(path, basic(reader), caller.signal);
		await blocked("cancel-wait", changes.archive.wait, pid);
		caller.abort();
		await client.query("COMMIT");
		await failure(await pending, 500);
		expect(exec).not.toHaveBeenCalled();
	} finally {
		exec.mockRestore();
		client.release(true);
	}
	expect((await get()).status).toBe(200);
});

test("session usage cancellation before dispatch and during body settlement releases the fence", async () => {
	const caller = new AbortController();
	let destroyed = false;
	const stream = new Readable({
		read() {
			caller.abort(new Error("diagnostic"));
		},
		destroy(error, done) {
			setTimeout(() => {
				destroyed = true;
				done(error);
			}, 10);
		},
	});
	const exec = spyOn(ch(), "exec").mockResolvedValueOnce({
		stream,
		query_id: "internal",
		response_headers: {},
		http_status_code: 200,
	});
	try {
		await failure(
			await get(
				path,
				basic(reader),
				AbortSignal.abort(new Error("diagnostic")),
			),
			500,
		);
		await failure(
			await get(path, basic(reader), AbortSignal.abort("diagnostic")),
			500,
		);
		expect(exec).not.toHaveBeenCalled();
		await failure(await get(path, basic(reader), caller.signal), 500);
		expect(destroyed).toBe(true);
		expect(exec).toHaveBeenCalledTimes(1);
	} finally {
		exec.mockRestore();
	}
	expect((await get()).status).toBe(200);
});

test("session usage deadlines, quotas, incomplete reads and unexpected errors expose no partial results", async () => {
	const exec = spyOn(ch(), "exec");
	try {
		for (const [type, status, reason] of [
			["SET_SIZE_LIMIT_EXCEEDED", 413, "budget_exceeded"],
			["MEMORY_LIMIT_EXCEEDED", 503, "resource_exhausted"],
			["QUOTA_EXCEEDED", 503, "resource_exhausted"],
			["TIMEOUT_EXCEEDED", 504, "deadline_exceeded"],
			["OTHER", 500, undefined],
		] as const) {
			exec.mockRejectedValueOnce(
				Object.assign(new Error("diagnostic SELECT private"), { type }),
			);
			await failure(await get(), status, reason);
		}
		exec.mockResolvedValueOnce({
			stream: Readable.from([Buffer.from('{"data":[],"rows":1}')]),
			query_id: "internal",
			response_headers: {},
			http_status_code: 200,
		});
		await failure(await get(), 500);
	} finally {
		exec.mockRestore();
	}
	expect((await get()).status).toBe(200);
});

test("authentication, tenant, inactive Project and ingest-only denials never reach ClickHouse", async () => {
	const { secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: project,
		created_by_actor_id: durableActorId(owner.username),
		name: "Synthetic",
	});
	const exec = spyOn(ch(), "exec");
	try {
		await failure(await get(path, {}), 401);
		await failure(await get(path, { authorization: `Bearer ${secret}` }), 401);
		await failure(
			await get(path, { ...basic(owner), cookie: `${SESSION_COOKIE}=invalid` }),
			401,
		);
		await failure(await get(path, basic(outsider)), 404);
		await failure(
			await get(path.replace(filters.project_id, foreignProject)),
			404,
		);
		await failure(
			await get(path.replace(filters.project_id, randomUUID())),
			404,
		);
		for (const state of ["archived", "deleting"]) {
			const id = randomUUID();
			await pool.query(
				"INSERT INTO projects (id,organization_id,name,slug) VALUES ($1,$2,'Hidden',$1::uuid::text)",
				[id, organization],
			);
			await pool.query("UPDATE projects SET status=$1 WHERE id=$2", [
				state,
				id,
			]);
			await failure(
				await get(path.replace(filters.project_id, id), basic(owner)),
				404,
			);
		}
		expect(exec).not.toHaveBeenCalled();
	} finally {
		exec.mockRestore();
	}
});
