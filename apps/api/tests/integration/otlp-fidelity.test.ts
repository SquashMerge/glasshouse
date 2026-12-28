import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { type ClickHouseClient, createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization.js";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate.js";
import { migrate } from "../../src/db/migrate.js";
import { listObservations, listTraces } from "../../src/db/traces-query.js";
import {
	discoveryCandidates,
	discoverySettings,
} from "../../src/db/logical-traces.js";
import {
	deleteTraceObservations,
	deleteTraces,
	selectTraceRetentionBatch,
} from "../../src/db/governance.js";
import { _resetForTests as resetPubSub } from "../../src/db/valkey-pubsub.js";
import { _resetForTests as resetEventBus } from "../../src/lib/event-bus.js";
import { startOtlpGrpcServer } from "../../src/lib/otlp-grpc.js";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores.js";

const enabled = !!process.env.OTLP_SDK_PYTHON;
const integration = test.skipIf(!enabled);
const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const otherDatabase = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const organization = randomUUID();
const project = randomUUID();
const otherOrganization = randomUUID();
const otherProject = randomUUID();
const originalEnv = { ...process.env };
let admin: Pool;
let pool: Pool;
let chAdmin: ClickHouseClient;
let ch: ClickHouseClient;
let server: ReturnType<typeof Bun.serve>;
let closeGrpc: (() => Promise<void>) | null;
let createdPg = false;
const createdCh = new Set<string>();
let readAuth: string;
let otherAuth: string;
let ingestAuth: string;
let grpcPort: number;
let credentialId: string;
let pubSubConnections = 0;
const pubSubProbe = createServer((socket) => {
	pubSubConnections++;
	socket.destroy();
});
const directory = new URL("../../../../infra/db/clickhouse/", import.meta.url);

async function statements(client: ClickHouseClient, file: string) {
	for (const query of readFileSync(new URL(file, directory), "utf8")
		.replace(/^--.*$/gm, "")
		.split(";")
		.map((q) => q.trim())
		.filter(Boolean))
		await client.command({ query });
}
async function freePort(): Promise<number> {
	const socket = createServer();
	await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
	const port = (socket.address() as { port: number }).port;
	await new Promise<void>((resolve) => socket.close(() => resolve()));
	return port;
}

beforeAll(async () => {
	if (!enabled) return;
	// Replace any inherited sink with an owned connection-only probe before setup.
	await new Promise<void>((resolve) =>
		pubSubProbe.listen(0, "127.0.0.1", resolve),
	);
	process.env.VALKEY_PUBSUB_URL = `redis://127.0.0.1:${(pubSubProbe.address() as { port: number }).port}`;
	const config = otlpDisposableDatastores(process.env, database);
	admin = new Pool({ connectionString: config.postgresAdminUrl });
	await admin.query(`CREATE DATABASE ${database}`);
	createdPg = true;
	pool = new Pool({ connectionString: config.postgresUrl });
	await migrate({ DATABASE_URL: config.postgresUrl });
	chAdmin = createClient(config.clickhouseAdminOptions);
	await chAdmin.command({ query: `CREATE DATABASE ${database}` });
	createdCh.add(database);
	ch = createClient(config.clickhouseOptions);
	// Populate the previous schema before the production migration runner upgrades it.
	for (const file of readdirSync(directory)
		.filter((file) => file.endsWith(".sql") && file < "0008")
		.sort())
		await statements(ch, file);
	await ch.insert({
		table: "observations",
		format: "JSONEachRow",
		values: [
			{
				observation_id: "legacy",
				trace_id: "legacy",
				organization_id: organization,
				project_id: project,
				start_time: "2023-11-14 22:13:20.000",
				duration_ms: 1,
			},
		],
	});
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
	await statements(ch, "0008_otlp_trace_fidelity.sql");
	for (const [org, proj] of [
		[organization, project],
		[otherOrganization, otherProject],
	]) {
		await pool.query(
			`WITH o AS (INSERT INTO organizations (id, name, slug, default_project_id) VALUES ($1::uuid, 'Synthetic fidelity', $1::text, $2::uuid) RETURNING id) INSERT INTO projects (id, organization_id, name, slug) SELECT $2::uuid, id, 'Default', 'default' FROM o`,
			[org, proj],
		);
	}
	const credentials = [organization, otherOrganization].map((org, index) => ({
		username: `fidelity-${index}`,
		password: randomBytes(32).toString("base64url"),
		organization_id: org,
	}));
	process.env.DATABASE_URL = config.postgresUrl;
	process.env.CLICKHOUSE_URL = config.clickhouseOptions.url;
	process.env.CLICKHOUSE_DB = database;
	process.env.CLICKHOUSE_USER = config.clickhouseOptions.username;
	process.env.CLICKHOUSE_PASSWORD = config.clickhouseOptions.password;
	process.env.GLASSHOUSE_BASIC_AUTH_CREDENTIALS = JSON.stringify(credentials);
	process.env.GLASSHOUSE_REDACT_KEYS = "secret";
	process.env.GLASSHOUSE_REDACT_INPUT = "false";
	delete process.env.VALKEY_PUBSUB_URL;
	for (const credential of credentials)
		await bootstrapAuthorization({
			...process.env,
			GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
			GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: credential.username,
		});
	const auth = (index: number) =>
		`Basic ${Buffer.from(`${credentials[index]!.username}:${credentials[index]!.password}`).toString("base64")}`;
	readAuth = auth(0);
	otherAuth = auth(1);
	const { createApiApp } = await import("../../src/index.js");
	const app = createApiApp();
	server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
	grpcPort = await freePort();
	process.env.OTLP_GRPC_HOST = "127.0.0.1";
	process.env.OTLP_GRPC_PORT = String(grpcPort);
	closeGrpc = await startOtlpGrpcServer((request) => app.fetch(request));
	const response = await fetch(
		new URL("/v1/admin/otlp-credentials", server.url),
		{
			method: "POST",
			headers: { authorization: readAuth, "content-type": "application/json" },
			body: JSON.stringify({ project_id: project, name: "Synthetic fidelity" }),
		},
	);
	expect(response.status).toBe(201);
	const issued = (await response.json()) as {
		secret: string;
		credential: { id: string };
	};
	ingestAuth = `Bearer ${issued.secret}`;
	credentialId = issued.credential.id;
}, 60_000);

afterAll(async () => {
	if (!enabled) return;
	try {
		await closeGrpc?.();
		server?.stop(true);
		const { closeClickHouseClient } = await import(
			"../../src/db/clickhouse.js"
		);
		const { pgPool, authenticationPool } = await import(
			"../../src/db/postgres.js"
		);
		await closeClickHouseClient();
		await pgPool().end();
		await authenticationPool().end();
		await ch?.close();
		await pool?.end();
		for (const db of createdCh)
			await chAdmin.command({ query: `DROP DATABASE ${db} SYNC` });
		await chAdmin?.close();
		if (createdPg) await admin.query(`DROP DATABASE ${database}`);
		await admin?.end();
	} finally {
		resetEventBus();
		resetPubSub();
		try {
			if (pubSubProbe.listening)
				await new Promise<void>((resolve, reject) =>
					pubSubProbe.close((error) => (error ? reject(error) : resolve())),
				);
		} finally {
			for (const key of Object.keys(process.env))
				if (!(key in originalEnv)) delete process.env[key];
			Object.assign(process.env, originalEnv);
		}
	}
});

integration(
	"fidelity fixture never connects to an inherited Valkey pub/sub sink",
	async () => {
		const response = await fetch(new URL("/v1/traces", server.url), {
			method: "POST",
			headers: {
				authorization: ingestAuth,
				"x-glasshouse-project-id": project,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				resourceSpans: [
					{
						scopeSpans: [
							{
								spans: [
									{
										traceId: randomBytes(16).toString("hex"),
										spanId: randomBytes(8).toString("hex"),
										name: "pubsub-isolation",
										startTimeUnixNano: "1700000000000000001",
										endTimeUnixNano: "1700000000000000002",
									},
								],
							},
						],
					},
				],
			}),
		});
		expect(response.status).toBe(200);
		await Bun.sleep(250);
		expect(pubSubConnections).toBe(0);
	},
);

integration(
	"ClickHouse upgrade/replay preserves legacy rows without invented nanos; fresh schema matches",
	async () => {
		const result = await ch.query({
			query:
				"SELECT start_time_unix_nano, end_time_unix_nano, duration_nano, precise_duration_ms, otlp, duration_ms FROM observations WHERE observation_id = 'legacy'",
			format: "JSONEachRow",
		});
		expect(await result.json()).toEqual([
			{
				start_time_unix_nano: null,
				end_time_unix_nano: null,
				duration_nano: null,
				precise_duration_ms: null,
				otlp: "",
				duration_ms: 1,
			},
		]);
		await chAdmin.command({ query: `CREATE DATABASE ${otherDatabase}` });
		createdCh.add(otherDatabase);
		const config = otlpDisposableDatastores(originalEnv, otherDatabase);
		await applyClickHouseMigrations(
			createClient(config.clickhouseOptions),
			async (run) => run(),
		);
		const columns = async (db: string) => {
			const result = await chAdmin.query({
				query:
					"SELECT table, name, type, default_expression FROM system.columns WHERE database = {db:String} AND table IN ('traces','observations') ORDER BY table, position",
				query_params: { db },
				format: "JSONEachRow",
			});
			return result.json();
		};
		expect(await columns(otherDatabase)).toEqual(await columns(database));
	},
	30_000,
);

const support = randomUUID();
const root = {
	traceId: "1".repeat(32),
	spanId: "1".repeat(16),
	name: "support.root",
	startTimeUnixNano: "1700000000000000001",
	endTimeUnixNano: "1700000001000000001",
	attributes: [
		{ key: "input.value", value: { stringValue: "support question" } },
	],
};
const childSpan = {
	...root,
	parentSpanId: root.spanId,
	spanId: "2".repeat(16),
	name: "support.child",
	startTimeUnixNano: "1700000000500000001",
	endTimeUnixNano: "1700000003000000003",
	attributes: [],
};

async function send(
	spans: object[],
	attributes: object[] = [],
	scope = support,
	auth = readAuth,
) {
	const response = await fetch(new URL("/v1/traces", server.url), {
		method: "POST",
		headers: {
			authorization: auth,
			"x-glasshouse-project-id": scope,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			resourceSpans: [{ resource: { attributes }, scopeSpans: [{ spans }] }],
		}),
	});
	expect(response.status).toBe(200);
}

async function read(
	path: string,
	params: Record<string, string> = {},
	scope: string = support,
	auth = readAuth,
	status = 200,
) {
	const url = new URL(`/v1/${path}`, server.url);
	url.search = new URLSearchParams({ project_id: scope, ...params }).toString();
	const response = await fetch(url, { headers: { authorization: auth } });
	expect(response.status).toBe(status);
	return response.json();
}

integration("logical trace: child, identical retry, then root", async () => {
	await pool.query(
		"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Synthetic support', 'support')",
		[support, organization],
	);
	await send([childSpan]);
	await send([childSpan]);
	await send([root]);
	const page = await read("traces");
	expect(page.total).toBe(1);
	expect(page.items).toHaveLength(1);
	expect(page.items[0]).toMatchObject({
		trace_id: root.traceId,
		name: root.name,
		input_text: "support question",
		start_time: "2023-11-14T22:13:20.000Z",
		end_time: "2023-11-14T22:13:23.000Z",
		start_time_unix_nano: root.startTimeUnixNano,
		end_time_unix_nano: childSpan.endTimeUnixNano,
		duration_nano: "3000000002",
		duration_ms: 3000.000002,
	});
	const detail = await read(`traces/${root.traceId}`);
	expect(detail.trace).toEqual(page.items[0]);
	expect(
		detail.observations.map((item: { name: string }) => item.name),
	).toEqual([root.name, childSpan.name]);
	expect(
		(
			await read("traces", {
				"filter[duration]": ">3000",
				"filter[name]": "support.root",
			})
		).total,
	).toBe(1);
	expect(
		(await read("traces", { "filter[name]": "support.child" })).total,
	).toBe(0);
	expect((await read("observations")).total).toBe(2);
});

const windowFilter = {
	"filter[time.from]": "2023-11-14T22:13:19.000Z",
	"filter[time.to]": "2023-11-14T22:13:24.000Z",
};
const exact = {
	...windowFilter,
	"filter[resource.bench.run_id]": "run-1",
	"filter[attr.bench.trial_id]": "case-1",
};
function label(key: string, stringValue: string) {
	return { key, value: { stringValue } };
}

integration(
	"bounded discovery: only matching canonical spans in one resource context",
	async () => {
		const id = "4".repeat(32);
		const attrs = [label("bench.trial_id", "case-1")];
		const source = [
			label("bench.run_id", "run-1"),
			label("session.id", "fallback"),
			label("deployment.environment.name", "canary"),
			label("service.version", "rev-1"),
		];
		await send([{ ...root, traceId: id, attributes: attrs }], source, project);
		const clash = "5".repeat(32);
		await send([{ ...root, traceId: clash }], source, project);
		await send(
			[{ ...childSpan, traceId: clash, attributes: attrs }],
			[label("bench.run_id", "run-10")],
			project,
		);
		for (const path of ["traces", "observations"]) {
			const matches = await read(path, exact, project);
			expect(matches.total).toBe(1);
			expect(matches.items[0].trace_id).toBe(id);
			expect(await read(path, exact, project.toUpperCase())).toEqual(matches);
			const normalized = await read(
				path,
				{
					...exact,
					"filter[env]": "canary",
					"filter[agent_version]": "rev-1",
					"filter[session_id]": "fallback",
				},
				project,
			);
			expect(normalized.total).toBe(1);
			if (path === "traces")
				expect(normalized.items[0]).toMatchObject({
					env: "canary",
					agent_version: "rev-1",
					session_id: "fallback",
				});
			expect(
				(
					await read(
						path,
						{ ...exact, "filter[attr.session.id]": "fallback" },
						project,
					)
				).total,
			).toBe(0);
			expect(
				(
					await read(
						path,
						{ ...exact, "filter[resource.bench.trial_id]": "case-1" },
						project,
					)
				).total,
			).toBe(0);
		}
	},
);

integration(
	"equal starts, conflicts and retries stay distinct across traces, Projects and organizations",
	async () => {
		const scope = randomUUID();
		await pool.query(
			"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Paging', 'paging')",
			[scope, organization],
		);
		const ids = ["a".repeat(32), "b".repeat(32)];
		const resource = [
			label("bench.trial_id", "paging"),
			label("session.id", "wrong"),
			label("service.version", "wrong"),
			label("deployment.environment.name", "wrong"),
		];
		const attrs = [
			label("session.id", "span"),
			label("agent.version", "v2"),
			label("env", "qa"),
		];
		const filters = {
			...windowFilter,
			"filter[resource.bench.trial_id]": "paging",
			"filter[session_id]": "span",
			"filter[agent_version]": "v2",
			"filter[env]": "qa",
		};
		for (const traceId of ids) {
			const first = { ...root, traceId, attributes: attrs };
			const conflict = {
				...first,
				name: "loser",
				endTimeUnixNano: "1700000000000000999",
				attributes: [label("session.id", "losing")],
			};
			const secondRoot = {
				...first,
				spanId: "9".repeat(16),
				name: "higher-id",
				attributes: [],
				status: { code: 2 },
			};
			const copies = [first, conflict, secondRoot];
			if (traceId === ids[0]) copies.reverse();
			for (const copy of copies) await send([copy], resource, scope);
			await send(copies, resource, scope);
			const detail = await read(`traces/${traceId}`, {}, scope);
			expect(await read(`traces/${traceId}`, {}, scope.toUpperCase())).toEqual(
				detail,
			);
			expect(detail.trace).toMatchObject({
				name: root.name,
				status: "error",
				env: "qa",
				agent_version: "v2",
				session_id: "span",
			});
			expect(detail.observations.map((o: { name: string }) => o.name)).toEqual([
				root.name,
				secondRoot.name,
			]);
		}
		for (const [tenantProject, auth] of [
			[project, readAuth],
			[otherProject, otherAuth],
		] as const) {
			await send(
				[{ ...root, traceId: ids[0], name: "foreign", attributes: attrs }],
				resource,
				tenantProject,
				auth,
			);
			expect(
				(await read("traces", filters, tenantProject, auth)).items.map(
					(t: { name: string }) => t.name,
				),
			).toEqual(["foreign"]);
		}
		const targetPath = `traces/${ids[0]}`;
		const target = { observation_ids: root.spanId };
		const focused = await read(targetPath, target, scope.toUpperCase());
		expect(focused.trace).toEqual((await read(targetPath, {}, scope)).trace);
		expect(focused.observations).toMatchObject([
			{ name: root.name, observation_id: root.spanId },
		]);
		expect(focused.next_cursor).toBeUndefined();
		const single = { observation_id: root.spanId };
		expect(await read(targetPath, single, scope.toUpperCase())).toEqual(
			focused,
		);
		await read(targetPath, { ...single, ...target }, scope, readAuth, 400);
		await read(
			targetPath,
			{ observation_id: "f".repeat(16) },
			scope,
			readAuth,
			404,
		);
		expect(
			(
				await read(
					targetPath,
					{ observation_ids: `${root.spanId},${"9".repeat(16)}` },
					scope,
				)
			).observations,
		).toHaveLength(2);
		expect(
			(await read(targetPath, { observation_ids: "f".repeat(16) }, scope))
				.observations,
		).toEqual([]);
		expect(
			(await read(targetPath, target, otherProject, otherAuth)).observations,
		).toMatchObject([{ name: "foreign" }]);
		await read(targetPath, target, scope, otherAuth, 404);
		for (const invalid of [
			"",
			"not-an-id",
			`${root.spanId},${root.spanId}`,
			Array.from({ length: 8 }, (_, i) => String(i + 1).repeat(16)).join(","),
		])
			await read(
				targetPath,
				{ observation_ids: invalid },
				scope,
				readAuth,
				400,
			);
		await read(targetPath, { ...target, cursor: "abc" }, scope, readAuth, 400);
		for (const path of ["traces", "observations"]) {
			const first = await read(path, { ...filters, limit: "1" }, scope);
			expect(first.total).toBe(2);
			expect(first.items[0]).toMatchObject({
				trace_id: ids[1],
				name: root.name,
			});
			const cursor = first.next_cursor;
			expect(typeof cursor).toBe("string");
			const sameProject = await read(
				path,
				{ ...filters, cursor },
				scope.toUpperCase(),
			);
			expect(sameProject.items).toMatchObject([{ trace_id: ids[0] }]);
			const continuations: Record<string, string>[] = [
				{ cursor },
				{ offset: "1" },
			];
			for (const continuation of continuations) {
				const next = await read(path, { ...filters, ...continuation }, scope);
				expect(next.total).toBe(2);
				expect(next.items.map((o: { trace_id: string }) => o.trace_id)).toEqual(
					[ids[0]],
				);
				expect(next.next_cursor).toBeUndefined();
			}
			await read(path, { ...filters, cursor }, project, readAuth, 400);
			await read(path, { ...filters, cursor }, otherProject, otherAuth, 400);
			await read(path, { ...filters, cursor }, scope, otherAuth, 404);
			await read(
				path,
				{ ...filters, cursor, "filter[env]": "prod" },
				scope,
				readAuth,
				400,
			);
			expect(
				(
					await read(
						path,
						{ ...windowFilter, "filter[session_id]": "losing" },
						scope,
					)
				).total,
			).toBe(0);
		}
	},
	30000,
);

integration(
	"live discovery rechecks canonical winners, typed labels and redaction",
	async () => {
		const id = "6".repeat(32);
		const attrs = [
			label("bench.run_id", "late"),
			label("bench.trial_id", "123"),
		];
		const filters = {
			...windowFilter,
			"filter[attr.bench.run_id]": "late",
			"filter[attr.bench.trial_id]": "123",
		};
		await send([{ ...childSpan, traceId: id, attributes: attrs }], [], project);
		await send(
			[
				{
					...root,
					traceId: id,
					startTimeUnixNano: "1700000005000000000",
					endTimeUnixNano: "1700000006000000000",
				},
			],
			[],
			project,
		);
		const late = await read("traces", filters, project);
		expect(late.items[0]).toMatchObject({
			name: root.name,
			end_time: "2023-11-14T22:13:26.000Z",
		});
		await send(
			[{ ...childSpan, traceId: id, startTimeUnixNano: "1699999998999999999" }],
			[],
			project,
		);
		for (const [idx, values] of [
			[attrs[0], { key: "bench.trial_id", value: { intValue: "123" } }],
			[...attrs, attrs[1]],
		].entries()) {
			await send(
				[{ ...root, traceId: String(idx + 7).repeat(32), attributes: values }],
				[],
				project,
			);
		}
		const previous = process.env.GLASSHOUSE_REDACT_KEYS;
		try {
			process.env.GLASSHOUSE_REDACT_KEYS = "bench.trial_id";
			await send(
				[{ ...root, traceId: "9".repeat(32), attributes: attrs }],
				attrs,
				project,
			);
		} finally {
			process.env.GLASSHOUSE_REDACT_KEYS = previous;
		}
		const before = process.env.GLASSHOUSE_REDACT_INPUT;
		try {
			process.env.GLASSHOUSE_REDACT_INPUT = "true";
			await send(
				[{ ...root, traceId: "c".repeat(32), attributes: attrs }],
				attrs,
				project,
			);
		} finally {
			process.env.GLASSHOUSE_REDACT_INPUT = before;
		}
		for (const path of ["traces", "observations"]) {
			expect((await read(path, filters, project)).total).toBe(0);
			expect(
				(
					await read(
						path,
						{ ...windowFilter, "filter[resource.bench.trial_id]": "123" },
						project,
					)
				).total,
			).toBe(0);
		}
	},
);

integration(
	"discovery survives scoped physical restore and follows whole-trace and Project deletion",
	async () => {
		const scope = randomUUID();
		await pool.query(
			"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Lifecycle', 'lifecycle')",
			[scope, organization],
		);
		const resource = [label("bench.run_id", "lifecycle")];
		const filters = {
			...windowFilter,
			"filter[resource.bench.run_id]": "lifecycle",
		};
		await send([childSpan], resource, scope);
		await send([root], resource, scope);
		await send([root], resource, otherProject, otherAuth);
		const original = await read("traces", filters, scope);
		expect(original.items).toHaveLength(1);
		const tables = ["observations", "traces"];
		const query_params = { organization, scope };
		const where =
			"WHERE organization_id = {organization:String} AND project_id = {scope:String}";
		for (const table of tables) {
			await ch.command({ query: `CREATE TABLE saved_${table} AS ${table}` });
			await ch.command({
				query: `INSERT INTO saved_${table} SELECT * FROM ${table} ${where}`,
				query_params,
			});
		}
		const cutoff = new Date("2023-11-15T00:00:00Z");
		expect(
			(await selectTraceRetentionBatch(organization, scope, cutoff, 3))
				.traceIds,
		).toEqual([]);
		const batch = await selectTraceRetentionBatch(
			organization,
			scope,
			cutoff,
			4,
		);
		expect(batch).toEqual({ traceIds: [root.traceId], physicalUnits: 4 });
		await deleteTraceObservations(organization, scope, cutoff, batch.traceIds);
		await deleteTraces(organization, scope, cutoff, batch.traceIds);
		for (const table of tables) {
			expect((await read(table, {}, scope)).total).toBe(0);
			await ch.command({
				query: `INSERT INTO ${table} SELECT * FROM saved_${table} ${where}`,
				query_params,
			});
			await ch.command({ query: `DROP TABLE saved_${table} SYNC` });
		}
		expect(await read("traces", filters, scope)).toEqual(original);
		expect((await read("observations", filters, scope)).total).toBe(2);
		const deletion = await fetch(new URL(`/v1/projects/${scope}`, server.url), {
			method: "DELETE",
			headers: { authorization: readAuth, "content-type": "application/json" },
			body: JSON.stringify({ confirmation_name: "Lifecycle" }),
		});
		expect(deletion.status).toBe(204);
		for (const table of tables) {
			const rows = await ch.query({
				query: `SELECT trace_id FROM ${table} ${where}`,
				query_params,
				format: "JSONEachRow",
			});
			expect(await rows.json()).toEqual([]);
			expect((await read(table, filters, otherProject, otherAuth)).total).toBe(
				1,
			);
		}
	},
	30000,
);

integration(
	"discovery prunes unrelated histories on both list and total queries",
	async () => {
		const scope = randomUUID();
		await pool.query(
			"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Performance', 'performance')",
			[scope, organization],
		);
		const unrelated = 131072;
		const filters = {
			organization_id: organization,
			project_id: scope,
			discovery: ["resource.bench.run_id=target"],
			time_from: windowFilter["filter[time.from]"],
			time_to: windowFilter["filter[time.to]"],
		};
		for (const table of ["traces", "observations"]) {
			const obs = table === "observations";
			await ch.command({
				query: `INSERT INTO ${table} (organization_id, project_id, trace_id, start_time${obs ? ", observation_id, discovery" : ""})
			SELECT {organization_id:String}, {project_id:String}, leftPad(toString(number),32,'0'), toDateTime64('2023-11-14 22:13:20',3)
			${obs ? ", '0000000000000001', ['env=common', if(number = 65536, 'resource.bench.run_id=target', concat('resource.bench.run_id=noise',toString(number)))]" : ""}
			FROM numbers(${unrelated + 1})`,
				query_params: { organization_id: organization, project_id: scope },
			});
		}
		const reads: number[] = [];
		const measured = {
			query: async (request: Parameters<ClickHouseClient["query"]>[0]) => {
				expect(request.query).not.toContain("otlp");
				const plan = await ch.query({
					...request,
					query: `EXPLAIN indexes=1 ${request.query}`,
					format: "JSONEachRow",
					clickhouse_settings: {
						...request.clickhouse_settings,
						use_query_condition_cache: 0,
						use_skip_indexes_on_data_read: 0,
					},
				});
				const lines = (await plan.json<{ explain: string }>()).map((row) =>
					row.explain.trim(),
				);
				const actual = await ch.query({ ...request, format: "JSON" });
				const result = (await actual.json()) as {
					data: unknown[];
					statistics: { rows_read: number };
				};
				const count = result.statistics.rows_read;
				reads.push(count);
				const candidate = request.query.startsWith(
					"SELECT trace_id FROM observations",
				);
				console.info(
					"synthetic discovery",
					candidate
						? "candidates"
						: request.query.startsWith("SELECT count")
							? "total"
							: "page",
					count,
					"rows read; plan:",
					lines.filter((line) => /Name: idx_|Granules:/.test(line)).join(" "),
				);
				if (candidate) expect(lines).toContain("Name: idx_discovery");
				expect(count).toBeLessThan(unrelated / 2);
				return { json: async () => result.data };
			},
		} as ClickHouseClient;
		const query_params = {
			organization_id: organization,
			project_id: scope,
			time_from: "2023-11-14 22:13:19.000",
			time_to: "2023-11-14 22:13:24.000",
		};
		const candidates = discoveryCandidates(filters.discovery, query_params);
		const selected = await measured.query({
			query: candidates.query,
			query_params,
			clickhouse_settings: discoverySettings,
			format: "JSONEachRow",
		});
		expect(await selected.json()).toHaveLength(1);
		for (const query of [listTraces, listObservations]) {
			const page = await query(measured, filters, 10);
			expect(page.total).toBe(1);
			expect(page.items.map((item) => item.trace_id)).toEqual([
				"65536".padStart(32, "0"),
			]);
		}
		expect(reads).toHaveLength(5);
		const rejected = await read(
			"observations",
			{ ...windowFilter, "filter[env]": "common" },
			scope,
			readAuth,
			413,
		);
		expect(rejected.code).toBe("PAYLOAD_TOO_LARGE");
	},
	30000,
);

for (const transport of ["http", "grpc"])
	for (const allText of [false, true]) {
		integration(
			`official ${transport} SDK fidelity, exact nanos, redaction=${allText}, retry and authenticated tenant denial`,
			async () => {
				process.env.GLASSHOUSE_REDACT_INPUT = String(allText);
				const child = Bun.spawn(
					[
						process.env.OTLP_SDK_PYTHON!,
						new URL(
							"../../../../infra/scripts/otlp-fidelity-sdk.py",
							import.meta.url,
						).pathname,
					],
					{
						stdin: "pipe",
						stdout: "pipe",
						stderr: "pipe",
						env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1" },
					},
				);
				child.stdin.write(
					JSON.stringify({
						transport,
						api: server.url.toString().replace(/\/$/, ""),
						grpc: `127.0.0.1:${grpcPort}`,
						project,
						other_project: otherProject,
						read_auth: readAuth,
						other_auth: otherAuth,
						ingest_auth: ingestAuth,
						all_text: allText,
					}),
				);
				child.stdin.end();
				const [stdout, stderr, exit] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
				const exported = JSON.parse(stdout);
				const rows = await ch.query({
					query:
						"SELECT count() AS count FROM observations WHERE trace_id = {id:String}",
					query_params: { id: exported.trace_id },
					format: "JSONEachRow",
				});
				expect(Number((await rows.json<{ count: string }>())[0]?.count)).toBe(
					2,
				);
			},
			30_000,
		);
	}

integration(
	"bounded JSON detail preserves counts, precision and every continuation page",
	async () => {
		process.env.GLASSHOUSE_REDACT_INPUT = "false";
		const id = randomBytes(16).toString("hex");
		const start = 1700000000000999999n;
		const text = "界".repeat(2_731);
		const attribute = (key: string, value: string) => ({
			key,
			value: { stringValue: value },
		});
		const spans = Array.from({ length: 12 }, (_, index) => ({
			traceId: id,
			spanId: (index + 1).toString(16).padStart(16, "0"),
			name: "bounded",
			startTimeUnixNano: (start + BigInt(index)).toString(),
			endTimeUnixNano: (start + BigInt(index) + 2n).toString(),
			flags: 769,
			traceState: "vendor=span",
			droppedAttributesCount: 3,
			droppedEventsCount: 4,
			droppedLinksCount: 5,
			status: { code: 2, message: "status" },
			attributes: [
				attribute("input.value", text),
				attribute("output.value", text),
			],
			events: [
				{
					name: "exception",
					timeUnixNano: "18446744073709551615",
					droppedAttributesCount: 6,
					attributes: [
						attribute("exception.message", text),
						attribute("exception.stacktrace", text),
					],
				},
			],
			links: [
				{
					traceId: id,
					spanId: "0011223344556677",
					flags: 513,
					traceState: "vendor=link",
					droppedAttributesCount: 7,
				},
			],
		}));
		const response = await fetch(new URL("/v1/traces", server.url), {
			method: "POST",
			headers: {
				authorization: ingestAuth,
				"x-glasshouse-project-id": project,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				resourceSpans: [
					{
						schemaUrl: "resource-schema",
						resource: { droppedAttributesCount: 8 },
						scopeSpans: [
							{
								schemaUrl: "scope-schema",
								scope: { name: "scope", droppedAttributesCount: 9 },
								spans,
							},
						],
					},
				],
			}),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({});
		let cursor: string | undefined;
		const seen = new Set<string>();
		let pages = 0;
		do {
			const url = new URL(`/v1/traces/${id}?project_id=${project}`, server.url);
			if (cursor) url.searchParams.set("cursor", cursor);
			const response = await fetch(url, {
				headers: { authorization: readAuth },
			});
			expect(response.status).toBe(200);
			const bytes = await response.text();
			expect(Buffer.byteLength(bytes)).toBeLessThanOrEqual(262_144);
			const page = JSON.parse(bytes);
			for (const row of page.observations) {
				expect(seen.has(row.observation_id)).toBe(false);
				seen.add(row.observation_id);
				expect(row.duration_nano).toBe("2");
				expect(row.duration_ms).toBe(0.000002);
				expect(row.otlp).toMatchObject({
					schema_version: 1,
					truncated: true,
					flags: 769,
					trace_state: "vendor=span",
					dropped_attributes_count: 3,
					dropped_events_count: 4,
					dropped_links_count: 5,
					resource: { dropped_attributes_count: 8 },
					scope: { dropped_attributes_count: 9 },
				});
				expect(Buffer.byteLength(JSON.stringify(row.otlp))).toBeLessThanOrEqual(
					32_768,
				);
			}
			cursor = page.next_cursor;
			expect(++pages).toBeLessThan(12);
		} while (cursor);
		expect(seen.size).toBe(12);
		expect(pages).toBeGreaterThan(1);
		await expect(
			ch.insert({
				table: "observations",
				format: "JSONEachRow",
				values: [
					{
						observation_id: "invalid",
						trace_id: id,
						organization_id: organization,
						project_id: project,
						start_time: "2023-11-14 22:13:20.000",
						otlp: "x".repeat(32_769),
					},
				],
			}),
		).rejects.toThrow();
	},
);

integration(
	"revoked ingestion credential cannot persist event/link spans",
	async () => {
		const revoked = await fetch(
			new URL(
				`/v1/admin/otlp-credentials/${credentialId}/revoke?project_id=${project}`,
				server.url,
			),
			{ method: "POST", headers: { authorization: readAuth } },
		);
		expect(revoked.status).toBe(200);
		const response = await fetch(new URL("/v1/traces", server.url), {
			method: "POST",
			headers: {
				authorization: ingestAuth,
				"x-glasshouse-project-id": project,
				"content-type": "application/json",
			},
			body: "{}",
		});
		expect(response.status).toBe(401);
	},
);
