import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type ClickHouseClient, createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization.js";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate.js";
import { ch, closeClickHouseClient } from "../../src/db/clickhouse.js";
import { LocalCredentialStore } from "../../src/db/local-credentials.js";
import {
	csrfForSession,
	LocalSessionStore,
	SESSION_COOKIE,
} from "../../src/db/local-sessions.js";
import { migrate } from "../../src/db/migrate.js";
import { createOtlpCredential } from "../../src/db/otlp-credentials.js";
import { authenticationPool, pgPool } from "../../src/db/postgres.js";
import { durableActorId } from "../../src/middleware/auth.js";
import { Score, ScoreList } from "../../src/schemas/scores.js";
import { TraceUsage } from "../../src/schemas/traces.js";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores.js";

const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const organization = randomUUID();
const project = randomUUID();
const mixedCaseOther = "aBcDeF01-2345-4abc-8def-0123456789ab";
const other = mixedCaseOther.toLowerCase();
const trace = randomBytes(16).toString("hex");
const observation = randomBytes(8).toString("hex");
const owner = {
	username: "scores-owner",
	password: randomBytes(32).toString("base64url"),
	organization_id: organization,
};
function basic(user: typeof owner) {
	return `Basic ${Buffer.from(`${user.username}:${user.password}`).toString("base64")}`;
}
const auth = basic(owner);
const user = { ...owner, username: "scores-user", password: randomUUID() };
const outsider = {
	username: "scores-outsider",
	password: randomUUID(),
	organization_id: randomUUID(),
};
const foreignProject = randomUUID();
const userId = durableActorId(user.username);
const score = {
	project_id: project,
	target: { type: "observation", trace_id: trace, observation_id: observation },
	name: "compliant",
	value: { type: "boolean", value: false },
	evaluator: { name: "refund-policy", version: "v1" },
} as const;
let app: ReturnType<typeof import("../../src/index.js").createApiApp>;
let admin: Pool;
let pool: Pool;
let clickhouseAdmin: ClickHouseClient;
let createdPg = false;
let createdCh = false;
const original = { ...process.env };

beforeAll(async () => {
	const config = otlpDisposableDatastores(process.env, database);
	admin = new Pool({ connectionString: config.postgresAdminUrl });
	await admin.query(`CREATE DATABASE ${database}`);
	createdPg = true;
	clickhouseAdmin = createClient(config.clickhouseAdminOptions);
	await clickhouseAdmin.command({ query: `CREATE DATABASE ${database}` });
	createdCh = true;
	await migrate({ DATABASE_URL: config.postgresUrl });
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
	Object.assign(process.env, {
		DATABASE_URL: config.postgresUrl,
		CLICKHOUSE_URL: config.clickhouseOptions.url,
		CLICKHOUSE_USER: config.clickhouseOptions.username,
		CLICKHOUSE_PASSWORD: config.clickhouseOptions.password,
		CLICKHOUSE_DB: database,
		GLASSHOUSE_BASIC_AUTH_CREDENTIALS: JSON.stringify([owner, user, outsider]),
		GLASSHOUSE_DEFAULT_ORGANIZATION_ID: organization,
	});
	delete process.env.VALKEY_PUBSUB_URL;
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
		[organization, project],
		[outsider.organization_id, foreignProject],
	])
		await pool.query(
			`WITH o AS (
		INSERT INTO organizations (id,name,slug,default_project_id) VALUES ($1,'Scores',$1::uuid::text,$2) RETURNING id
	) INSERT INTO projects (id,organization_id,name,slug) SELECT $2,id,'Default','default' FROM o`,
			ids,
		);
	await pool.query(
		"INSERT INTO projects (id,organization_id,name,slug) VALUES ($1,$2,'Other','other')",
		[other, organization],
	);
	await bootstrapAuthorization({
		...process.env,
		GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
		GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: owner.username,
	});
	await pool.query(
		"INSERT INTO organization_actor_roles (organization_id, actor_id, role) VALUES ($1,$2,'user')",
		[organization, userId],
	);
	await pool.query(
		"INSERT INTO organization_actor_roles (organization_id, actor_id, role) VALUES ($1,$2,'user')",
		[outsider.organization_id, durableActorId(outsider.username)],
	);
	const { createApiApp } = await import("../../src/index.js");
	app = createApiApp();
	await ingest(project, trace, observation);
}, 60_000);

afterAll(async () => {
	try {
		await closeClickHouseClient();
		await pool?.end();
		if (app) await authenticationPool().end();
		if (createdCh)
			await clickhouseAdmin.command({
				query: `DROP DATABASE ${database} SYNC`,
			});
	} finally {
		try {
			if (createdPg)
				await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
		} finally {
			await clickhouseAdmin?.close();
			await admin?.end();
			for (const key of [
				"DATABASE_URL",
				"CLICKHOUSE_URL",
				"CLICKHOUSE_USER",
				"CLICKHOUSE_PASSWORD",
				"CLICKHOUSE_DB",
				"GLASSHOUSE_BASIC_AUTH_CREDENTIALS",
				"GLASSHOUSE_DEFAULT_ORGANIZATION_ID",
				"VALKEY_PUBSUB_URL",
			]) {
				if (original[key] === undefined) delete process.env[key];
				else process.env[key] = original[key];
			}
		}
	}
});

async function ingest(projectId: string, traceId: string, spanId: string) {
	const response = await app.request("/v1/traces", {
		method: "POST",
		headers: {
			authorization: auth,
			"content-type": "application/json",
			"x-glasshouse-project-id": projectId,
		},
		body: JSON.stringify({
			resourceSpans: [
				{
					scopeSpans: [
						{
							spans: [
								{
									traceId,
									spanId,
									name: "refund-policy",
									startTimeUnixNano: "1700000000000000000",
								},
							],
						},
					],
				},
			],
		}),
	});
	expect(response.status).toBe(200);
}
function submit(body: unknown, key: string, authorization = auth) {
	return app.request("/v1/scores", {
		method: "POST",
		headers: {
			authorization,
			"content-type": "application/json",
			"idempotency-key": key,
		},
		body: JSON.stringify(body),
	});
}
function read(path: string, authorization = auth) {
	return app.request(`/v1/scores${path}`, { headers: { authorization } });
}

const presence = (projectId: string, traceId: string, ids: string[] = []) =>
	`/targets/presence?project_id=${projectId}&trace_id=${traceId}${ids.length ? `&observation_ids=${ids.join(",")}` : ""}`;

test("presence returns only requested exact targets, including older false and zero scores", async () => {
	const parent = randomBytes(16).toString("hex");
	const ids = Array.from({ length: 100 }, () => randomBytes(8).toString("hex"));
	const old = ids[99]!;
	const sibling = ids[0]!;
	const request = presence(project, parent, ids);
	await ingest(project, parent, old);
	await ingest(other, parent, old);
	const target = { ...score.target, trace_id: parent, observation_id: old };
	expect((await submit({ ...score, target }, "old")).status).toBe(201);
	expect(await (await read(request)).json()).toEqual({
		trace_has_scores: false,
		observation_ids: [old],
	});
	expect(await (await read(presence(other, parent, ids))).json()).toEqual({
		trace_has_scores: false,
		observation_ids: [],
	});
	expect(
		(
			await submit(
				{
					...score,
					target: { type: "trace", trace_id: parent },
					value: { type: "numeric", value: 0 },
				},
				"zero",
			)
		).status,
	).toBe(201);
	await pool.query(
		`INSERT INTO api_scores (organization_id,project_id,writer_id,key_digest,trace_id,observation_id,name,evaluator_name,evaluator_version,numeric_value)
		 SELECT $1::uuid,$2::uuid,$3::uuid,gen_random_bytes(32),$4,$5,'newer','support','v1',1 FROM generate_series(1,500)
		 UNION ALL SELECT $1,$2,$3,gen_random_bytes(32),$6,$7,'other-trace','support','v1',1
		 UNION ALL SELECT $1,$8,$3,gen_random_bytes(32),$4,$7,'other-project','support','v1',1`,
		[organization, project, userId, parent, observation, trace, sibling, other],
	);
	expect(await (await read(request, basic(user))).json()).toEqual({
		trace_has_scores: true,
		observation_ids: [old],
	});
	expect(await (await read(presence(project, parent))).json()).toEqual({
		trace_has_scores: true,
		observation_ids: [],
	});
	expect(await (await read(presence(other, parent, ids))).json()).toEqual({
		trace_has_scores: false,
		observation_ids: [sibling],
	});
	expect((await read(request, basic(outsider))).status).toBe(404);
	expect((await read(presence(foreignProject, parent, ids))).status).toBe(404);
	expect((await read(request, "")).status).toBe(401);
});

test("presence rejects invalid, repeated or oversized selectors", async () => {
	const path = presence(project, trace);
	for (const suffix of [
		`project_id=${project}`,
		`trace_id=${trace}`,
		"limit=1",
		"observation_ids=",
		`observation_ids=${observation}&observation_ids=${observation}`,
		`observation_ids=${observation},${observation}`,
		`observation_ids=${observation},`,
		"observation_ids=AAAAAAAAAAAAAAAA",
		"observation_ids=short",
		`observation_ids=${Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(16, "0")).join(",")}`,
	])
		expect((await read(`${path}&${suffix}`)).status).toBe(400);
	expect((await read(presence(project, "bad"))).status).toBe(400);
	expect((await read(`/targets/presence?project_id=${project}`)).status).toBe(
		400,
	);
});

test("records false for an ingested Observation and reads back the authenticated writer", async () => {
	const response = await submit(score, "first");
	expect(response.status).toBe(201);
	const saved = Score.parse(await response.json());
	expect(saved).toEqual({
		...score,
		id: expect.any(String),
		created_at: expect.any(String),
		writer_id: durableActorId(owner.username),
		source: "api",
	});
	const detail = await read(`/${saved.id}?project_id=${project}`);
	expect(detail.status).toBe(200);
	expect(await detail.json()).toEqual(saved);
});

test("a lost response is replayable after expiry; neither conflicts nor retries need live telemetry", async () => {
	const traceId = randomBytes(16).toString("hex");
	await ingest(project, traceId, observation);
	const body = {
		...score,
		target: { type: "trace", trace_id: traceId },
		name: "correctness",
		value: { type: "numeric", value: 0 },
	};
	expect((await submit(body, "lost")).status).toBe(201);
	await ch().command({
		query:
			"ALTER TABLE traces DELETE WHERE trace_id = {trace:String} SETTINGS mutations_sync=1",
		query_params: { trace: traceId },
	});
	const replay = await submit(
		{
			...body,
			project_id: project.toUpperCase(),
			value: { value: 0, type: "numeric" },
		},
		"lost",
	);
	expect(replay.status).toBe(200);
	const saved = await replay.json();
	expect(saved).toMatchObject(body);
	expect(await (await submit(body, "lost")).json()).toEqual(saved);
	expect((await submit({ ...body, target: score.target }, "lost")).status).toBe(
		409,
	);
	expect((await submit(body, "new")).status).toBe(404);
});

test("telemetry failure neither claims a new key nor prevents a stored replay, conflict or read", async () => {
	const saved = Score.parse(await (await submit(score, "available")).json());
	const lookup = spyOn(ch(), "query").mockRejectedValue(
		new Error("private lookup details"),
	);
	try {
		expect(await (await submit(score, "available")).json()).toEqual(saved);
		expect(
			(await submit({ ...score, name: "different" }, "available")).status,
		).toBe(409);
		expect((await read(`/${saved.id}?project_id=${project}`)).status).toBe(200);
		expect(lookup).not.toHaveBeenCalled();
		const response = await submit(score, "outage");
		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain("private lookup details");
	} finally {
		lookup.mockRestore();
	}
	expect((await submit(score, "outage")).status).toBe(201);
});

test("concurrent first writers serialize exact replay and conflicting category", async () => {
	const body = {
		...score,
		value: { type: "categorical", value: "needs_review" },
	};
	const responses = await Promise.all(
		Array.from({ length: 5 }, () => submit(body, "concurrent")),
	);
	expect(responses.map((r) => r.status).sort()).toEqual([
		200, 200, 200, 200, 201,
	]);
	const scores = await Promise.all(
		responses.map(async (r) => Score.parse(await r.json())),
	);
	expect(scores[0]).toMatchObject(body);
	expect(new Set(scores.map((s) => s.id)).size).toBe(1);
	const race = await Promise.all([submit(body, "race"), submit(score, "race")]);
	expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
});

test("strict targets require the same Project and trace, not just a matching span elsewhere", async () => {
	const otherTrace = randomBytes(16).toString("hex");
	const otherSpan = randomBytes(8).toString("hex");
	await ingest(project, otherTrace, otherSpan);
	await ingest(other, trace, otherSpan);
	const wrong = await submit(
		{ ...score, target: { ...score.target, observation_id: otherSpan } },
		"parent",
	);
	expect(wrong.status).toBe(404);
	const missing = await submit(
		{
			...score,
			target: { type: "trace", trace_id: randomBytes(16).toString("hex") },
		},
		"parent",
	);
	expect(missing.status).toBe(404);
	expect(await wrong.json()).toEqual(await missing.json());
	// A split export and a retry are existence witnesses, not separate targets.
	await ingest(project, trace, otherSpan);
	await ingest(project, trace, otherSpan);
	expect(
		(
			await submit(
				{ ...score, target: { ...score.target, observation_id: otherSpan } },
				"parent",
			)
		).status,
	).toBe(201);
});

test("targeted trace detail returns only the exact retained observation within its Project and parent", async () => {
	const parent = randomBytes(16).toString("hex");
	const sibling = randomBytes(16).toString("hex");
	const target = randomBytes(8).toString("hex");
	await ingest(other, parent, observation);
	await ingest(other, parent, target);
	await ingest(other, sibling, observation);
	await ingest(project, parent, observation);
	const detail = (
		projectId: string,
		traceId: string,
		spanId = target,
		authorization = auth,
	) =>
		app.request(
			`/v1/traces/${traceId}?project_id=${projectId}&observation_id=${spanId}`,
			{ headers: { authorization } },
		);
	const response = await detail(other, parent);
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body.trace).toMatchObject({ trace_id: parent, project_id: other });
	expect(body.observations).toEqual([
		expect.objectContaining({
			project_id: other,
			trace_id: parent,
			observation_id: target,
			name: "refund-policy",
		}),
	]);
	expect(body.observations[0]).not.toHaveProperty("organization_id");
	expect(body).not.toHaveProperty("next_cursor");
	for (const denied of [
		await detail(other, sibling),
		await detail(project, parent),
		await detail(other, parent, target, basic(outsider)),
		await detail(mixedCaseOther, parent, target, basic(outsider)),
		await detail(foreignProject, parent),
	]) {
		expect(denied.status).toBe(404);
		expect(await denied.text()).not.toContain("refund-policy");
	}
	expect((await detail(`${mixedCaseOther}x`, parent)).status).toBe(400);
	expect((await detail(other, parent, "bad")).status).toBe(400);
	expect(
		(await detail(other, parent, `${target}&cursor=unexpected`)).status,
	).toBe(400);
	expect(
		(await detail(other, parent, `${target}&observation_id=${observation}`))
			.status,
	).toBe(400);
	const variants = [
		await detail(mixedCaseOther, parent),
		await detail(other.toUpperCase(), parent),
	];
	expect(variants.map((result) => result.status)).toEqual([200, 200]);
	// Read times can differ; selector casing still must not change any evidence.
	function comparableDetail(detail: typeof body) {
		expect(TraceUsage.parse(detail.trace_usage)).toEqual(detail.trace_usage);
		return {
			...detail,
			trace_usage: { ...detail.trace_usage, read_started_at: "<read time>" },
		};
	}
	const expected = comparableDetail(body);
	for (const result of variants)
		expect(comparableDetail(await result.json())).toEqual(expected);
});

test("Project and Actor isolate idempotency; a valid OTLP bearer has no score capability", async () => {
	await ingest(other, trace, observation);
	const first = await submit(score, "scope");
	const second = await submit({ ...score, project_id: other }, "scope");
	const third = await submit(score, "scope", basic(user));
	for (const response of [first, second, third])
		expect(response.status).toBe(201);
	const { id } = Score.parse(await first.json());
	expect((await read(`/${id}?project_id=${other}`)).status).toBe(404);
	expect((await read(`/${id}?project_id=${randomUUID()}`)).status).toBe(404);
	expect(Score.parse(await third.json()).writer_id).toBe(userId);
	const foreign = basic(outsider);
	expect((await submit(score, "scope", foreign)).status).toBe(404);
	expect(
		(await submit({ ...score, project_id: foreignProject }, "scope", foreign))
			.status,
	).toBe(404);
	expect((await read(`/${id}?project_id=${project}`, foreign)).status).toBe(
		404,
	);
	expect((await read(`?project_id=${project}`, foreign)).status).toBe(404);
	expect(
		await (await read(`?project_id=${foreignProject}`, foreign)).json(),
	).toEqual({ items: [], next_cursor: null });
	const { secret } = await createOtlpCredential(pool, {
		organization_id: organization,
		project_id: project,
		name: "Synthetic",
		created_by_actor_id: durableActorId(owner.username),
	});
	const bearer = `Bearer ${secret}`;
	expect(
		(
			await app.request(
				`/v1/traces/${trace}?project_id=${project}&observation_id=${observation}`,
				{ headers: { authorization: bearer } },
			)
		).status,
	).toBe(401);
	expect((await submit(score, "scope", bearer)).status).toBe(401);
	expect((await read(`?project_id=${project}`, bearer)).status).toBe(401);
	expect(
		(await read(presence(project, trace, [observation]), bearer)).status,
	).toBe(401);
	expect((await read(`/${id}?project_id=${project}`, bearer)).status).toBe(401);
	expect((await read(`?project_id=${project}`, "")).status).toBe(401);
});

test("rejects coercion, unbounded labels, ambiguous selectors and reported provenance", async () => {
	for (const override of [
		{ project_id: undefined },
		{ name: "a".repeat(65) },
		{ name: "free text" },
		{ writer_id: userId },
		{ source: "api" },
		{ metadata: {} },
		{ evaluator: { name: "tool", version: "" } },
		{ target: { ...score.target, type: "trace" } },
		{ target: { type: "observation", observation_id: observation } },
		{ value: { type: "boolean", value: "false" } },
		{ value: { type: "numeric", value: null } },
		{ value: { type: "categorical", value: "not valid" } },
	])
		expect((await submit({ ...score, ...override }, "invalid")).status).toBe(
			400,
		);
	expect((await submit(score, "")).status).toBe(400);
	expect((await submit(score, "bad,key")).status).toBe(400);
	expect(
		(await submit({ ...score, name: "a".repeat(4096) }, "invalid")).status,
	).toBe(413);
	expect((await read(`/${randomUUID()}`)).status).toBe(400);
	expect(
		(await read(`/${randomUUID()}?project_id=${project}&project_id=${other}`))
			.status,
	).toBe(400);
});

test("pages tied timestamps by descending ID and rejects a boundary outside the result set", async () => {
	const { rows } = await pool.query<{ id: string }>(
		`INSERT INTO api_scores (organization_id, project_id, writer_id, key_digest, trace_id, name, evaluator_name, evaluator_version, numeric_value, created_at)
		SELECT $1,$2,$3,gen_random_bytes(32),$4,'tied','support','v1',0,now() FROM generate_series(1,2) RETURNING id`,
		[organization, project, userId, trace],
	);
	const ids = rows
		.map(({ id }) => id)
		.sort()
		.reverse();
	const path = `?project_id=${project}&name=tied&limit=1`;
	const first = ScoreList.parse(await (await read(path)).json());
	const last = ScoreList.parse(
		await (await read(`${path}&cursor=${first.next_cursor}`)).json(),
	);
	expect([...first.items, ...last.items].map((item) => item.id)).toEqual(ids);
	expect(last.next_cursor).toBeNull();
	const id = randomUUID();
	const binding = createHash("sha256")
		.update(
			JSON.stringify([organization, { project_id: project, name: "tied" }, id]),
		)
		.digest("base64url");
	expect((await read(`${path}&cursor=${id}.${binding}`)).status).toBe(400);
});

test("keyset pagination binds the Project and each exact filter without dropping older rows after newer inserts", async () => {
	const body = { ...score, name: "page" };
	const ids = new Set<string>();
	for (let i = 0; i < 3; i++)
		ids.add(Score.parse(await (await submit(body, `page-${i}`)).json()).id);
	await submit(
		{ ...body, target: { type: "trace", trace_id: trace } },
		"page-trace",
	);
	await submit(
		{ ...body, evaluator: { ...body.evaluator, version: "v2" } },
		"page-version",
	);
	await submit(
		{ ...body, evaluator: { ...body.evaluator, name: "other" } },
		"page-eval",
	);
	const filters = new URLSearchParams({
		project_id: project,
		trace_id: trace,
		target_type: "observation",
		observation_id: observation,
		name: "page",
		evaluator: "refund-policy",
		evaluator_version: "v1",
		limit: "1",
	});
	const response = await read(`?${filters}`);
	expect(response.status).toBe(200);
	const first = ScoreList.parse(await response.json());
	expect(first.items).toHaveLength(1);
	expect(ids.delete(first.items[0]!.id)).toBe(true);
	expect(first.next_cursor).toBeString();
	filters.set("cursor", first.next_cursor!);
	for (const field of [
		"trace_id",
		"target_type",
		"observation_id",
		"name",
		"evaluator",
		"evaluator_version",
		"project_id",
	]) {
		const changed = new URLSearchParams(filters);
		if (field === "project_id") changed.set(field, other);
		else if (field === "trace_id")
			changed.set(field, randomBytes(16).toString("hex"));
		else changed.delete(field);
		expect((await read(`?${changed}`)).status).toBe(400);
	}
	await submit(body, "page-new");
	filters.set("limit", "2");
	const last = ScoreList.parse(await (await read(`?${filters}`)).json());
	expect(last.items).toHaveLength(2);
	for (const item of last.items) expect(ids.delete(item.id)).toBe(true);
	expect(last.next_cursor).toBeNull();
	for (const invalid of [
		"limit=101",
		"cursor=bad",
		"limit=0",
		"name=x&name=y",
		"unknown=1",
		`observation_id=${observation}`,
		`trace_id=${trace}&observation_id=${observation}&target_type=trace`,
	]) {
		expect((await read(`?project_id=${project}&${invalid}`)).status).toBe(400);
	}
	expect((await read("")).status).toBe(400);
});

test("cookie wins over Basic, requires CSRF, and cannot replay after logout", async () => {
	const credentials = new LocalCredentialStore(pool, organization);
	const username = "scores-local";
	const password = randomBytes(32).toString("hex");
	const account = await credentials.provision(
		{ organizationId: organization, actorId: durableActorId(owner.username) },
		{ username, role: "user" },
	);
	await credentials.enroll(account.token, password);
	const sessions = new LocalSessionStore(pool, organization);
	const session = await sessions.login(username, password);
	if (!session) throw new Error("Synthetic login failed");
	const principal = await sessions.authenticate(session.token);
	if (!principal) throw new Error("Synthetic session unavailable");
	const post = (csrf: boolean) =>
		app.request("/v1/scores", {
			method: "POST",
			headers: {
				authorization: auth,
				cookie: `${SESSION_COOKIE}=${session.token}`,
				"content-type": "application/json",
				"idempotency-key": "session",
				...(csrf && { "x-glasshouse-csrf": csrfForSession(session.token) }),
			},
			body: JSON.stringify(score),
		});
	expect((await post(false)).status).toBe(403);
	const created = await post(true);
	expect(created.status).toBe(201);
	expect(Score.parse(await created.json()).writer_id).toBe(account.actorId);
	const check = () =>
		app.request(`/v1/scores${presence(project, trace)}`, {
			headers: { cookie: `${SESSION_COOKIE}=${session.token}` },
		});
	expect((await check()).status).toBe(200);
	await sessions.logout(principal);
	expect((await check()).status).toBe(401);
	expect((await post(true)).status).toBe(401);
}, 15000);

const changeRole =
	"UPDATE organization_actor_roles SET role=$3 WHERE organization_id=$1 AND actor_id=$2";
async function waitForBlock(pattern: string, blocker: number) {
	for (let i = 0; i < 150; i++) {
		const { rows } = await pool.query(
			`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
			AND wait_event_type='Lock' AND query LIKE $1 AND $2=ANY(pg_blocking_pids(pid))`,
			[pattern, blocker],
		);
		if (rows[0]) return rows[0].pid;
		await Bun.sleep(10);
	}
	throw new Error("Expected score authorization fence was not observed");
}

test("presence holds a read-only Actor's Project fence through the actual score query", async () => {
	const blocker = await pool.connect();
	try {
		await pool.query(changeRole, [organization, userId, "read_only"]);
		await blocker.query("BEGIN");
		await blocker.query("LOCK TABLE api_scores IN ACCESS EXCLUSIVE MODE");
		const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0]
			.pid;
		const path = presence(other, trace, [observation]);
		const result = read(path, basic(user));
		const reader = await waitForBlock("SELECT%FROM api_scores%", pid);
		const archive = pool.query(
			"UPDATE projects SET status='archived' WHERE id=$1",
			[other],
		);
		await waitForBlock("UPDATE projects%", reader);
		await blocker.query("COMMIT");
		expect((await result).status).toBe(200);
		await archive;
		expect((await read(path, basic(user))).status).toBe(404);
	} finally {
		await blocker.query("ROLLBACK");
		blocker.release();
		await pool.query("UPDATE projects SET status='active' WHERE id=$1", [
			other,
		]);
		await pool.query(changeRole, [organization, userId, "user"]);
	}
});

test("authorization first: insert holds the writer role until commit, then even replay is denied", async () => {
	const blocker = await pool.connect();
	try {
		await blocker.query("BEGIN");
		await blocker.query("LOCK TABLE api_scores IN SHARE MODE");
		const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0]
			.pid;
		const write = submit(score, "admitted", basic(user));
		const writer = await waitForBlock("INSERT INTO api_scores%", pid);
		const demote = pool.query(changeRole, [organization, userId, "read_only"]);
		await waitForBlock("UPDATE organization_actor_roles%", writer);
		await blocker.query("COMMIT");
		expect((await write).status).toBe(201);
		await demote;
		expect((await submit(score, "admitted", basic(user))).status).toBe(404);
		expect((await read(`?project_id=${project}`, basic(user))).status).toBe(
			200,
		);
	} finally {
		await blocker.query("ROLLBACK");
		blocker.release();
		await pool.query(changeRole, [organization, userId, "user"]);
	}
});

for (const event of ["archive", "demotion"]) {
	test(`${event} during target lookup: no Project/role lock retained and final authorization denies insert`, async () => {
		await ingest(other, trace, observation);
		const concurrent = await pool.connect();
		const query = ch().query.bind(ch());
		// Interpose only to choose the interleaving. The actual lookup still goes to ClickHouse.
		const lookup = spyOn(ch(), "query").mockImplementationOnce(
			async (options) => {
				await concurrent.query("BEGIN");
				await concurrent.query("SET LOCAL lock_timeout='1s'");
				if (event === "archive")
					await concurrent.query(
						"UPDATE projects SET status='archived' WHERE id=$1",
						[other],
					);
				else
					await concurrent.query(changeRole, [
						organization,
						userId,
						"read_only",
					]);
				await concurrent.query("COMMIT");
				return query(options);
			},
		);
		try {
			const result = await submit(
				{ ...score, name: event, project_id: other },
				event,
				basic(user),
			);
			expect(lookup).toHaveBeenCalledTimes(1);
			expect(result.status).toBe(404);
			expect(
				(await pool.query("SELECT 1 FROM api_scores WHERE name=$1", [event]))
					.rowCount,
			).toBe(0);
			if (event === "archive")
				expect((await read(`?project_id=${other}`)).status).toBe(404);
		} finally {
			lookup.mockRestore();
			await concurrent.query("ROLLBACK");
			concurrent.release();
			if (event === "archive")
				await pool.query("UPDATE projects SET status='active' WHERE id=$1", [
					other,
				]);
			else await pool.query(changeRole, [organization, userId, "user"]);
		}
	});
}

test("permanent deletion clears only the deleted Project, with no feedback or audit content", async () => {
	await ingest(other, trace, observation);
	const kept = await submit(score, "kept");
	const gone = await submit(
		{ ...score, project_id: other, name: "deleted_marker" },
		"discard",
	);
	expect(gone.status).toBe(201);
	const deletion = await app.request(`/v1/projects/${other}`, {
		method: "DELETE",
		headers: { authorization: auth, "content-type": "application/json" },
		body: JSON.stringify({ confirmation_name: "Other" }),
	});
	expect(deletion.status).toBe(204);
	expect(
		(await pool.query("SELECT 1 FROM api_scores WHERE project_id=$1", [other]))
			.rowCount,
	).toBe(0);
	expect(
		(await read(`/${Score.parse(await kept.json()).id}?project_id=${project}`))
			.status,
	).toBe(200);
	expect(
		(await pool.query("SELECT 1 FROM scores WHERE project_id=$1", [project]))
			.rowCount,
	).toBe(0);
	expect(
		(
			await pool.query(
				"SELECT 1 FROM user_action_audit_events WHERE project_id=ANY($1)",
				[[project, other]],
			)
		).rowCount,
	).toBe(0);
	const events = await pool.query(
		"SELECT result FROM project_lifecycle_audit_events WHERE project_id=$1",
		[other],
	);
	expect(JSON.stringify(events.rows)).not.toContain("deleted_marker");
	for (const table of ["traces", "observations"]) {
		const result = await ch().query({
			query: `SELECT DISTINCT project_id FROM ${table} WHERE trace_id={trace:String}`,
			query_params: { trace },
			format: "JSONEachRow",
		});
		expect(await result.json()).toEqual([{ project_id: project }]);
	}
}, 15000);

test("presence ignores human feedback on the same target", async () => {
	const parent = randomBytes(16).toString("hex");
	await ingest(project, parent, observation);
	const feedback = await app.request("/v1/feedback", {
		method: "POST",
		headers: {
			authorization: auth,
			"content-type": "application/json",
			"idempotency-key": "human",
		},
		body: JSON.stringify({
			project_id: project,
			trace_id: parent,
			observation_id: observation,
			value: 1,
			metadata: { feedback: { schema_version: 1, sentiment: "positive" } },
		}),
	});
	expect(feedback.status).toBe(201);
	expect(
		await (await read(presence(project, parent, [observation]))).json(),
	).toEqual({ trace_has_scores: false, observation_ids: [] });
});
