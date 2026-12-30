import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { type ClickHouseClient, createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization.js";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate.js";
import { migrate } from "../../src/db/migrate.js";
import { listObservations, listTraces } from "../../src/db/traces-query.js";
import {
	MAX_TRACE_USAGE_OBSERVATIONS,
	readTraceUsage,
} from "../../src/db/trace-usage.js";
import { TraceUsage } from "../../src/schemas/traces.js";
import { SessionUsage } from "../../src/schemas/session-usage.js";
import { PolicyResponse } from "../../src/schemas/governance.js";
import {
	discoveryCandidates,
	discoverySettings,
	logicalObservations,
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
const reader = "fidelity-reader";
let readerAuth: string;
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
	const owners = [organization, otherOrganization].map((org, index) => ({
		username: `fidelity-${index}`,
		password: randomBytes(32).toString("base64url"),
		organization_id: org,
	}));
	const credentials = [
		...owners,
		{
			username: reader,
			password: randomBytes(32).toString("base64url"),
			organization_id: organization,
		},
	];
	process.env.DATABASE_URL = config.postgresUrl;
	process.env.CLICKHOUSE_URL = config.clickhouseOptions.url;
	process.env.CLICKHOUSE_DB = database;
	process.env.CLICKHOUSE_USER = config.clickhouseOptions.username;
	process.env.CLICKHOUSE_PASSWORD = config.clickhouseOptions.password;
	process.env.GLASSHOUSE_BASIC_AUTH_CREDENTIALS = JSON.stringify(credentials);
	process.env.GLASSHOUSE_REDACT_KEYS = "secret";
	process.env.GLASSHOUSE_REDACT_INPUT = "false";
	delete process.env.VALKEY_PUBSUB_URL;
	for (const credential of owners)
		await bootstrapAuthorization({
			...process.env,
			GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
			GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: credential.username,
		});
	const auth = (index: number) =>
		`Basic ${Buffer.from(`${credentials[index]!.username}:${credentials[index]!.password}`).toString("base64")}`;
	readAuth = auth(0);
	otherAuth = auth(1);
	readerAuth = auth(2);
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
	droppedAttributesCount?: number,
) {
	const response = await fetch(new URL("/v1/traces", server.url), {
		method: "POST",
		headers: {
			authorization: auth,
			"x-glasshouse-project-id": scope,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			resourceSpans: [
				{
					resource: { attributes, droppedAttributesCount },
					scopeSpans: [{ spans }],
				},
			],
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

function tokens(key: string, intValue: number | string) {
	return { key, value: { intValue } };
}

async function storedUsage(traceId: string, scope = project) {
	const result = await ch.query({
		query: `SELECT * FROM observations
			WHERE organization_id = {organization:String} AND project_id = {scope:String}
			AND trace_id = {traceId:String} ORDER BY observation_id`,
		query_params: { organization, scope, traceId },
		clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
		format: "JSONEachRow",
	});
	return result.json<Record<string, unknown>>();
}

async function sessionProject() {
	const id = randomUUID();
	await pool.query(
		"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1::uuid, $2, 'Session evidence', $1::text)",
		[id, organization],
	);
	return id;
}

async function approveSessionPolicy(scope: string, mode: "none" | "all_text") {
	const url = (path: string) =>
		new URL(`/v1/governance/policy/${path}`, server.url);
	const draft = await fetch(url("drafts"), {
		method: "POST",
		headers: { authorization: readAuth, "content-type": "application/json" },
		body: JSON.stringify({
			project_id: scope,
			retention: { traces: 30 },
			redaction: { mode, keys: mode === "none" ? ["session_id"] : [] },
		}),
	});
	expect(draft.status).toBe(201);
	const { policy } = PolicyResponse.parse(await draft.json());
	const approval = await fetch(
		url(`${policy.id}/approve?project_id=${scope}`),
		{
			method: "POST",
			headers: { authorization: readAuth },
		},
	);
	expect(approval.status).toBe(200);
	const active = PolicyResponse.parse(
		await read("governance/policy", {}, scope),
	);
	expect(active.policy.id).toBe(policy.id);
}

integration(
	"session attribution rejects ambiguous aliases and redacted fallback",
	async () => {
		const scope = await sessionProject();
		const decoy = await sessionProject();
		const dot = label("session.id", "Case+A");
		const alias = label("session_id", "Case+A");
		const competitor = label("session_id", "Removed-B");
		const normalized = ["session_id=Case+A", "env=production"];
		const projected = [...normalized, "attr.session.id=Case+A"];
		const absent = ["env=production"];
		const checks: [Record<string, unknown>, string][] = [];
		async function check(
			attributes: object[],
			resource: object[],
			discovery: string[],
			state = "unattributed",
			{
				spanDrops = 0,
				resourceDrops = 0,
				target = scope,
				traceId = randomBytes(16).toString("hex"),
			} = {},
		) {
			await send(
				[{ ...root, traceId, attributes, droppedAttributesCount: spanDrops }],
				resource,
				target,
				readAuth,
				resourceDrops,
			);
			const rows = await storedUsage(traceId, target);
			expect(rows).toHaveLength(1);
			const row = rows[0]!;
			expect(row.observation_id).toBe(root.spanId);
			expect(row.discovery).toEqual(discovery);
			const detail = JSON.parse(String(row.otlp));
			expect(detail.dropped_attributes_count).toBe(spanDrops);
			expect(detail.resource.dropped_attributes_count).toBe(resourceDrops);
			checks.push([row, state]);
			return row;
		}

		await check([dot], [], projected, "span_dot");
		await check([alias], [], normalized, "span_underscore");
		await check([], [dot], normalized, "resource_dot");
		await check([], [alias], normalized, "resource_underscore");
		await check([dot, competitor], [], projected);
		await check([dot, dot], [alias], normalized);
		await check([dot, alias], [], projected);
		await check([dot], [dot], projected);
		await check([], [alias, alias], absent);
		await check([], [], absent);
		await check([label("session.id", "")], [], absent);
		await check([label("session.id", "bad value")], [], absent);
		await check([tokens("session.id", 1)], [alias], normalized);
		await check([{ key: "session.id", value: {} }], [alias], normalized);
		await check([{ ...dot, extension: true }], [alias], normalized);
		await check([dot], [], projected, "unattributed", { resourceDrops: 1 });
		await check([], [dot], normalized, "unattributed", { spanDrops: 2 });

		await approveSessionPolicy(scope, "none");
		const traceId = randomBytes(16).toString("hex");
		const removed = await check(
			[dot, competitor],
			[],
			projected,
			"unattributed",
			{ traceId },
		);
		expect(JSON.stringify(removed)).not.toContain("Removed-B");
		await check([competitor], [dot], normalized);
		await check([dot], [competitor], projected);
		await check([alias], [], absent);
		await check([dot], [], projected, "span_dot", { target: decoy, traceId });
		expect(await storedUsage(traceId, scope)).toEqual([removed]);
		await approveSessionPolicy(scope, "all_text");
		await check([dot], [], []);

		for (const [row, state] of checks) {
			expect(row.session_attribution_version).toBe(1);
			expect(row.session_attribution_state).toBe(state);
		}
	},
	30_000,
);

integration(
	"session attribution survives clipping and preserves historical unknown",
	async () => {
		const scope = await sessionProject();
		const traceId = randomBytes(16).toString("hex");
		const padding = Array.from({ length: 100 }, (_, i) =>
			label(`pad.${i}`, "x".repeat(512)),
		);
		const attributes = [...padding, label("session.id", "BeyondClip")];
		await send([{ ...root, traceId, attributes }], [], scope);
		const rows = await storedUsage(traceId, scope);
		expect(rows).toHaveLength(1);
		for (const field of ["metadata", "otlp"]) {
			const payload = String(rows[0]![field]);
			expect(JSON.parse(payload).truncated).toBe(true);
			expect(payload).not.toContain("BeyondClip");
		}
		expect(rows[0]).toMatchObject({
			session_attribution_version: 1,
			session_attribution_state: "span_dot",
			discovery: [
				"session_id=BeyondClip",
				"env=production",
				"attr.session.id=BeyondClip",
			],
		});
		const legacy = await storedUsage("legacy");
		expect(legacy).toHaveLength(1);
		expect(legacy[0]).toMatchObject({
			session_attribution_version: 0,
			session_attribution_state: "unknown",
			discovery: [],
		});
	},
);

integration(
	"session attribution replays interrupted 0018 over populated 0017 without backfill",
	async () => {
		const name = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
		const options = otlpDisposableDatastores(
			originalEnv,
			name,
		).clickhouseOptions;
		await chAdmin.command({ query: `CREATE DATABASE ${name}` });
		createdCh.add(name);
		const client = createClient(options);
		const migration = "0018_observation_session_attribution.sql";
		const migrate = () => applyClickHouseMigrations(createClient(options));
		async function interrupt(at: "ddl" | "ledger") {
			const runner = createClient(options);
			const command = runner.command.bind(runner);
			const injection = spyOn(runner, "command").mockImplementation(
				(request) => {
					if (
						at === "ddl"
							? request.query.includes("observation_session_attribution_bounds")
							: request.query_params?.migration === migration
					)
						throw new Error("interrupted 0018");
					return command(request);
				},
			);
			try {
				await expect(applyClickHouseMigrations(runner)).rejects.toThrow(
					"interrupted 0018",
				);
			} finally {
				injection.mockRestore();
			}
		}
		async function query(sql: string) {
			const result = await client.query({ query: sql, format: "JSONEachRow" });
			return result.json<Record<string, unknown>>();
		}
		const ledger = () =>
			query(
				"SELECT migration, checksum FROM glasshouse_schema_migrations ORDER BY migration",
			);
		const rows = () =>
			query("SELECT * FROM observations ORDER BY observation_id");
		const old = {
			organization_id: organization,
			project_id: project,
			trace_id: root.traceId,
			observation_id: root.spanId,
			start_time: "2023-11-14 22:13:20.000",
			span_rank: "v17",
			discovery: ["session_id=A", "env=production", "attr.session.id=A"],
		};
		try {
			await interrupt("ddl");
			const prior = await ledger();
			expect(prior).toHaveLength(17);
			expect(prior.at(-1)?.migration).toBe(
				"0017_observation_retained_text_evidence.sql",
			);
			await client.insert({
				table: "observations",
				format: "JSONEachRow",
				values: [old],
			});
			const before = await rows();
			expect(before).toHaveLength(1);
			expect(before[0]).toMatchObject(old);
			expect(before[0]).not.toHaveProperty("session_attribution_version");
			expect(before[0]).not.toHaveProperty("session_attribution_state");
			await client.command({
				query:
					"ALTER TABLE observations ADD COLUMN session_attribution_version UInt8 DEFAULT 0",
			});
			await interrupt("ledger");
			expect(await ledger()).toEqual(prior);
			const upgraded = {
				...before[0],
				session_attribution_version: 0,
				session_attribution_state: "unknown",
			};
			expect(await rows()).toEqual([upgraded]);
			await migrate();
			await client.insert({
				table: "observations",
				format: "JSONEachRow",
				values: [{ ...old, observation_id: childSpan.spanId }],
			});
			await migrate();
			const checksum = createHash("sha256")
				.update(readFileSync(new URL(migration, directory)))
				.digest("hex");
			expect(await ledger()).toEqual([...prior, { migration, checksum }]);
			expect(await rows()).toEqual([
				upgraded,
				{ ...upgraded, observation_id: childSpan.spanId },
			]);
		} finally {
			await client.close();
		}
	},
	30_000,
);

integration(
	"session attribution retries keep the first physical write across writers and approved policy changes",
	async () => {
		const scope = await sessionProject();
		const attributes = [label("session_id", "First")];
		const span = () => ({
			...root,
			traceId: randomBytes(16).toString("hex"),
			attributes,
		});
		const oldFirst = span();
		const newFirst = span();
		// Reproduce the pre-0018 wire token independently, omitting both new columns.
		async function oldWrite(item: typeof oldFirst) {
			const body = JSON.stringify({
				resourceSpans: [
					{ resource: { attributes: [] }, scopeSpans: [{ spans: [item] }] },
				],
			});
			const digest = createHash("sha256")
				.update(
					JSON.stringify({
						identity: "otlp-wire-v1",
						organization_id: organization,
						project_id: scope,
						fallback_project_id: scope,
						wire_digest: createHash("sha256")
							.update(`json\0${body}`)
							.digest("hex"),
					}),
				)
				.digest("hex");
			await ch.insert({
				table: "observations",
				format: "JSONEachRow",
				clickhouse_settings: {
					insert_deduplicate: 1,
					insert_deduplication_token: `glasshouse:otlp:observations:${digest}`,
				},
				values: [
					{
						organization_id: organization,
						project_id: scope,
						trace_id: item.traceId,
						observation_id: item.spanId,
						start_time: "2023-11-14 22:13:20.000",
						discovery: ["session_id=First", "env=production"],
					},
				],
			});
		}
		const physical = async (item: typeof oldFirst) => {
			const result = await ch.query({
				query: `SELECT * FROM traces WHERE organization_id = {organization:String}
					AND project_id = {scope:String} AND trace_id = {id:String}`,
				query_params: { organization, scope, id: item.traceId },
				format: "JSONEachRow",
			});
			return {
				traces: await result.json(),
				observations: await storedUsage(item.traceId, scope),
			};
		};
		await oldWrite(oldFirst);
		const legacy = await storedUsage(oldFirst.traceId, scope);
		expect(legacy).toHaveLength(1);
		expect(legacy[0]).toMatchObject({
			session_attribution_version: 0,
			session_attribution_state: "unknown",
		});
		await send([oldFirst], [], scope);
		expect(await storedUsage(oldFirst.traceId, scope)).toEqual(legacy);
		await send([newFirst], [], scope);
		const first = await physical(newFirst);
		expect(first.traces).toHaveLength(1);
		expect(first.observations).toHaveLength(1);
		expect(first.observations[0]).toMatchObject({
			session_attribution_version: 1,
			session_attribution_state: "span_underscore",
		});
		await oldWrite(newFirst);
		expect(await physical(newFirst)).toEqual(first);
		await approveSessionPolicy(scope, "none");
		await send([newFirst], [], scope);
		expect(await physical(newFirst)).toEqual(first);
		const fresh = span();
		await send([fresh], [], scope);
		const reloaded = await physical(fresh);
		expect(reloaded.observations).toHaveLength(1);
		expect(reloaded.observations[0]).toMatchObject({
			session_attribution_version: 1,
			session_attribution_state: "unattributed",
			discovery: ["env=production"],
		});
		expect(JSON.stringify(reloaded)).not.toContain("First");
	},
);

async function reportTokens(attributes: object[], resource: object[] = []) {
	const traceId = randomBytes(16).toString("hex");
	await send(
		[{ ...root, traceId, kind: 3, attributes }],
		resource,
		project,
		ingestAuth,
	);
	const rows = await storedUsage(traceId);
	expect(rows.length).toBe(1);
	expect(rows[0]?.observation_id).toBe(root.spanId);
	return rows[0]!;
}

integration(
	"reported tokens: accepted HTTP span persists its input count",
	async () => {
		const row = await reportTokens([
			label("openinference.span.kind", "LLM"),
			tokens("gen_ai.usage.input_tokens", "37"),
			label("input.value", "界"),
		]);
		expect(row.usage_input_tokens).toBe("37");
		expect(row.usage_input_tokens_state).toBe("gen_ai.usage.input_tokens");
		expect(row.usage_version).toBe(1);
		expect(row.usage_invocation).toBe("confirmed");
		expect(row.input_pre_clip_bytes).toBe(3);
		const detail = await read(`traces/${row.trace_id}`, {}, project);
		expect(detail.trace.project_id).toBe(project);
		expect(detail.trace_usage).toMatchObject({
			observations: 1,
			eligible: 1,
			contributing: 1,
			input_tokens: { reported_sum: "37", contributing: 1 },
		});
		expect(detail.observations).toHaveLength(1);
		const observation = detail.observations[0];
		expect(observation.observation_id).toBe(root.spanId);
		expect(observation.input_text).toBe("界");
		expect(Object.keys(observation).some((key) => /^usage_/.test(key))).toBe(
			false,
		);
		expect({
			usage: observation.usage,
			retained_text: observation.retained_text,
		}).toEqual({
			usage: {
				schema_version: 1,
				invocation: "confirmed",
				input_tokens: {
					status: "reported",
					count: 37,
					source: "gen_ai.usage.input_tokens",
				},
				output_tokens: { status: "absent" },
				cache_read_input_tokens: { status: "absent" },
				cache_write_input_tokens: { status: "absent" },
				reasoning_tokens: { status: "absent" },
				total_tokens: { status: "absent" },
			},
			retained_text: {
				schema_version: 1,
				input: { pre_clip_bytes: 3, retained_bytes: 3, clipped: false },
				output: null,
			},
		});
	},
);

integration("reported tokens: zero without a derived total", async () => {
	const row = await reportTokens(
		[
			tokens("llm.token_count.prompt", 13),
			tokens("gen_ai.usage.output_tokens", "0"),
			tokens("gen_ai.usage.cache_read.input_tokens", 3),
			tokens("llm.token_count.prompt_details.cache_write", 4),
			tokens("llm.token_count.completion_details.reasoning", 0),
		],
		[tokens("llm.token_count.total", 13)],
	);
	expect(row.usage_invocation).toBe("unproven");
	expect(row.usage_input_tokens).toBe("13");
	expect(row.usage_input_tokens_state).toBe("llm.token_count.prompt");
	expect(row.usage_output_tokens).toBe("0");
	expect(row.usage_output_tokens_state).toBe("gen_ai.usage.output_tokens");
	expect(row.usage_cache_read_input_tokens).toBe("3");
	expect(row.usage_cache_read_input_tokens_state).toBe(
		"gen_ai.usage.cache_read.input_tokens",
	);
	expect(row.usage_cache_write_input_tokens).toBe("4");
	expect(row.usage_cache_write_input_tokens_state).toBe(
		"llm.token_count.prompt_details.cache_write",
	);
	expect(row.usage_reasoning_tokens).toBe("0");
	expect(row.usage_reasoning_tokens_state).toBe(
		"llm.token_count.completion_details.reasoning",
	);
	expect(row.usage_total_tokens).toBeNull();
	expect(row.usage_total_tokens_state).toBe("absent");
	const { usage, retained_text } = (
		await read(`traces/${row.trace_id}`, {}, project)
	).observations[0];
	expect(usage).toEqual({
		schema_version: 1,
		invocation: "unproven",
		input_tokens: {
			status: "reported",
			count: 13,
			source: "llm.token_count.prompt",
		},
		output_tokens: {
			status: "reported",
			count: 0,
			source: "gen_ai.usage.output_tokens",
		},
		cache_read_input_tokens: {
			status: "reported",
			count: 3,
			source: "gen_ai.usage.cache_read.input_tokens",
		},
		cache_write_input_tokens: {
			status: "reported",
			count: 4,
			source: "llm.token_count.prompt_details.cache_write",
		},
		reasoning_tokens: {
			status: "reported",
			count: 0,
			source: "llm.token_count.completion_details.reasoning",
		},
		total_tokens: { status: "absent" },
	});
	expect(retained_text).toEqual({
		schema_version: 1,
		input: null,
		output: null,
	});
});

integration("reported tokens: total precedes both detail limits", async () => {
	const row = await reportTokens([
		label("openinference.span.kind", "LLM"),
		...Array.from({ length: 64 }, (_, i) =>
			label(`padding.${i}`, "x".repeat(1024)),
		),
		tokens("llm.token_count.total", String(Number.MAX_SAFE_INTEGER)),
	]);
	for (const detail of [row.metadata, row.otlp]) {
		expect(JSON.parse(String(detail)).truncated).toBe(true);
		expect(String(detail).includes("llm.token_count.total")).toBe(false);
	}
	expect(row.usage_total_tokens).toBe(String(Number.MAX_SAFE_INTEGER));
	expect(row.usage_total_tokens_state).toBe("llm.token_count.total");
	const detail = await read(`traces/${row.trace_id}`, {}, project);
	expect(detail.observations[0].usage.total_tokens).toEqual({
		status: "reported",
		count: Number.MAX_SAFE_INTEGER,
		source: "llm.token_count.total",
	});
	expect(detail.trace_usage.total_tokens.reported_sum).toBe(
		String(Number.MAX_SAFE_INTEGER),
	);
	const attributes = [
		label("openinference.span.kind", "LLM"),
		tokens("llm.token_count.total", 2),
		tokens("gen_ai.usage.input_tokens", 9),
		tokens("gen_ai.usage.output_tokens", 7),
		tokens("gen_ai.usage.cache_read.input_tokens", 3),
		tokens("llm.token_count.prompt_details.cache_write", 4),
		tokens("llm.token_count.completion_details.reasoning", 1),
	];
	await send(
		[
			{
				...root,
				traceId: row.trace_id,
				spanId: childSpan.spanId,
				kind: 3,
				attributes,
			},
		],
		[],
		project,
	);
	const next = await read(
		`traces/${row.trace_id}`,
		{ observation_id: root.spanId },
		project,
	);
	expect(withoutReadTime(next)).toMatchObject({
		input_tokens: { reported_sum: "9", absent: 1 },
		output_tokens: { reported_sum: "7", absent: 1 },
		cache_read_input_tokens: { reported_sum: "3" },
		cache_write_input_tokens: { reported_sum: "4" },
		reasoning_tokens: { reported_sum: "1" },
		total_tokens: {
			reported_sum: String(BigInt(Number.MAX_SAFE_INTEGER) + 2n),
			contributing: 2,
		},
	});
});

for (const [state, attributes] of [
	[
		"conflict",
		[
			tokens("gen_ai.usage.input_tokens", 8),
			tokens("llm.token_count.prompt", 9),
		],
	],
	[
		"duplicate",
		[tokens("llm.token_count.prompt", 8), tokens("llm.token_count.prompt", 8)],
	],
	["invalid", [tokens("gen_ai.usage.input_tokens", "9007199254740993")]],
] as const) {
	integration(`reported tokens: ${state} has no numeric result`, async () => {
		const row = await reportTokens([
			label("openinference.span.kind", "LLM"),
			...attributes,
		]);
		expect(row.usage_input_tokens_state).toBe(state);
		expect(row.usage_input_tokens).toBeNull();
		const detail = await read(`traces/${row.trace_id}`, {}, project);
		expect(detail.observations[0].usage.input_tokens).toEqual({
			status: state,
		});
		expect(detail.trace_usage.input_tokens).toMatchObject({
			eligible: 1,
			contributing: 0,
			reported_sum: null,
			[state]: 1,
		});
	});
}

integration("reported tokens: redaction blocks alias fallback", async () => {
	const before = process.env.GLASSHOUSE_REDACT_KEYS;
	try {
		process.env.GLASSHOUSE_REDACT_KEYS =
			"gen_ai.usage.input_tokens,llm.token_count.completion,openinference.span.kind,gen_ai.prompt.0.content";
		const row = await reportTokens([
			label("openinference.span.kind", "LLM"),
			tokens("gen_ai.usage.input_tokens", 8),
			tokens("llm.token_count.prompt", 9),
			tokens("llm.token_count.completion", 10),
			tokens("llm.token_count.total", 18),
			label("gen_ai.prompt.0.content", "removed"),
			label("input.value", "fallback"),
			label("output.value", ""),
		]);
		expect(row.usage_invocation).toBe("unproven");
		expect(row.usage_input_tokens).toBeNull();
		expect(row.usage_input_tokens_state).toBe("absent");
		expect(row.usage_output_tokens).toBeNull();
		expect(row.usage_output_tokens_state).toBe("absent");
		expect(row.usage_total_tokens).toBe("18");
		const detail = await read(`traces/${row.trace_id}`, {}, project);
		const observation = detail.observations[0];
		expect(observation.input_text).toBe("fallback");
		expect(detail.trace_usage).toMatchObject({
			unproven: 1,
			eligible: 0,
			total_tokens: { reported_sum: null },
		});
		expect(observation.usage.input_tokens).toEqual({ status: "absent" });
		expect(observation.usage.output_tokens).toEqual({ status: "absent" });
		expect(observation.retained_text).toEqual({
			schema_version: 1,
			input: null,
			output: { pre_clip_bytes: 0, retained_bytes: 0, clipped: false },
		});
	} finally {
		process.env.GLASSHOUSE_REDACT_KEYS = before;
	}
});

integration("reported tokens: short wrapper vs CLIENT LLM child", async () => {
	const traceId = randomBytes(16).toString("hex");
	const attributes = (kind: string) => [
		label("openinference.span.kind", kind),
		tokens("gen_ai.usage.input_tokens", 8),
	];
	await send(
		[
			{ ...root, traceId, kind: 1, attributes: attributes("AGENT") },
			{ ...childSpan, traceId, kind: 3, attributes: attributes("LLM") },
		],
		[],
		project,
	);
	const rows = await storedUsage(traceId);
	expect(
		rows.map((row) => [
			row.observation_id,
			row.usage_invocation,
			row.usage_input_tokens,
		]),
	).toEqual([
		[root.spanId, "excluded", "8"],
		[childSpan.spanId, "confirmed", "8"],
	]);
	const detail = await read(`traces/${traceId}`, {}, project);
	expect(detail.observations[0].usage.invocation).toBe("excluded");
	expect(detail.observations[0].usage.input_tokens).toEqual({
		status: "reported",
		count: 8,
		source: "gen_ai.usage.input_tokens",
	});
	expect(detail.observations[1].usage.invocation).toBe("confirmed");
	expect(detail.trace).not.toHaveProperty("usage");
	expect(detail.trace_usage).toMatchObject({
		excluded: 1,
		eligible: 1,
		input_tokens: { reported_sum: "8", contributing: 1 },
	});
});

function withoutReadTime(detail: { trace_usage: unknown }) {
	const { read_started_at, ...usage } = TraceUsage.parse(detail.trace_usage);
	expect(Number.isFinite(Date.parse(read_started_at))).toBe(true);
	return usage;
}

function comparableDetail(detail: { trace_usage: unknown }) {
	return { ...detail, trace_usage: withoutReadTime(detail) };
}

integration(
	"trace usage covers confirmed calls beyond the first REST page",
	async () => {
		const traceId = randomBytes(16).toString("hex");
		const spans = Array.from({ length: 8 }, (_, i) => ({
			...(i ? childSpan : root),
			traceId,
			spanId: String(i + 1).repeat(16),
			kind: i ? 3 : 1,
			attributes: [
				label("openinference.span.kind", i ? "LLM" : "AGENT"),
				tokens("gen_ai.usage.input_tokens", i || 28),
			],
		}));
		await send(spans, [], project, ingestAuth);
		expect(await storedUsage(traceId)).toHaveLength(8);
		const path = `traces/${traceId}`;
		const first = await read(path, {}, project);
		expect(first.trace.project_id).toBe(project);
		expect(first.observations).toHaveLength(7);
		expect(first.observations.at(-1).usage.input_tokens.count).toBe(6);
		expect(first.next_cursor).toEqual(expect.any(String));
		expect(first.trace_usage).toMatchObject({
			schema_version: 1,
			status: "available",
			source: "trace_derived",
			scope: "retained_trace",
			observations: 8,
			excluded: 1,
			eligible: 7,
			input_tokens: { reported_sum: "28", contributing: 7 },
			total_tokens: { reported_sum: null, absent: 7 },
		});
		await send(spans, [], project, ingestAuth);
		const expected = withoutReadTime(first);
		const last = spans.at(-1)!.spanId;
		const selectors: [Record<string, string>, string[]][] = [
			[{ cursor: first.next_cursor }, [last]],
			[{ observation_id: root.spanId }, [root.spanId]],
			[{ observation_ids: `${last},${root.spanId}` }, [root.spanId, last]],
			[{ observation_ids: "f".repeat(16) }, []],
		];
		for (const [selector, ids] of selectors) {
			const detail = await read(path, selector, project);
			expect(
				detail.observations.map(
					(o: { observation_id: string }) => o.observation_id,
				),
			).toEqual(ids);
			expect(withoutReadTime(detail)).toEqual(expected);
			expect(detail.next_cursor).toBeUndefined();
		}
		const scope = {
			organization_id: organization,
			project_id: project,
			trace_id: traceId,
		};
		const { signal } = new AbortController();
		expect(
			withoutReadTime({
				trace_usage: await readTraceUsage(ch, scope, signal, 8),
			}),
		).toEqual(expected);
		for (const limit of [7, 2]) {
			const over = await readTraceUsage(ch, scope, signal, limit);
			expect(TraceUsage.parse(over)).toMatchObject({
				status: "unavailable",
				reason: "budget_exceeded",
			});
			expect(over).not.toHaveProperty("input_tokens");
		}
		const limited = {
			query: (request: Parameters<ClickHouseClient["query"]>[0]) =>
				ch.query({
					...request,
					clickhouse_settings: {
						...request.clickhouse_settings,
						max_rows_to_read: "1",
					},
				}),
		} as ClickHouseClient;
		expect(await readTraceUsage(limited, scope, signal)).toMatchObject({
			status: "unavailable",
			reason: "budget_exceeded",
		});
		await send([{ ...spans[1], spanId: "9".repeat(16) }], [], project);
		const late = await read(path, { cursor: first.next_cursor }, project);
		expect(late.trace_usage).toMatchObject({
			observations: 9,
			eligible: 8,
			input_tokens: { reported_sum: "29" },
		});
	},
);

integration(
	"trace usage withholds nested and unresolved calls without masking independent reports",
	async () => {
		const traceId = randomBytes(16).toString("hex");
		const span = (id: string, parent?: string, kind = "LLM") => ({
			...root,
			traceId,
			spanId: id.repeat(16),
			parentSpanId: parent?.repeat(16),
			kind: 3,
			attributes: [
				label("openinference.span.kind", kind),
				tokens("llm.token_count.prompt", 91),
			],
		});
		const calls = [
			span("1"),
			span("2", "1", "CHAIN"),
			span("3", "2"),
			span("4", "f"),
			span("5", "6"),
			span("6", "5"),
			{ ...span("7"), kind: 1 },
			{
				...span("8"),
				attributes: [
					label("gen_ai.request.model", "model-only"),
					tokens("llm.token_count.total", 99),
				],
			},
			{
				...span("9", "7"),
				attributes: [
					label("openinference.span.kind", "LLM"),
					tokens("llm.token_count.prompt", 0),
					tokens("llm.token_count.completion", 2),
					tokens("gen_ai.usage.output_tokens", 3),
					tokens("llm.token_count.completion_details.reasoning", 1),
					tokens("llm.token_count.completion_details.reasoning", 1),
					tokens("gen_ai.usage.cache_read.input_tokens", 5),
					tokens("gen_ai.usage.cache_write.input_tokens", -1),
				],
			},
		];
		await send(calls, [], project);
		const detail = await read(
			`traces/${traceId}`,
			{ observation_id: root.spanId },
			project,
		);
		expect(withoutReadTime(detail)).toMatchObject({
			observations: 9,
			eligible: 6,
			excluded: 1,
			unproven: 2,
			unknown: 0,
			ambiguous: 5,
			contributing: 1,
			input_tokens: {
				reported_sum: "0",
				eligible: 6,
				contributing: 1,
				ambiguous: 5,
			},
			output_tokens: { reported_sum: null, conflict: 1, ambiguous: 5 },
			cache_read_input_tokens: { reported_sum: "5", contributing: 1 },
			cache_write_input_tokens: { reported_sum: null, invalid: 1 },
			reasoning_tokens: { reported_sum: null, duplicate: 1 },
			total_tokens: { reported_sum: null, absent: 1, ambiguous: 5 },
		});
	},
);

integration(
	"trace usage withholds both calls across an all-zero CHAIN wrapper but keeps an independent root",
	async () => {
		const traceId = randomBytes(16).toString("hex");
		const wrapper = "0".repeat(16);
		const independent = "3".repeat(16);
		const llm = (input: number) => [
			label("openinference.span.kind", "LLM"),
			tokens("gen_ai.usage.input_tokens", input),
		];
		await send(
			[
				{ ...root, traceId, kind: 3, attributes: llm(41) },
				{
					...childSpan,
					traceId,
					spanId: wrapper,
					kind: 1,
					attributes: [label("openinference.span.kind", "CHAIN")],
				},
				{
					...childSpan,
					traceId,
					parentSpanId: wrapper,
					kind: 3,
					attributes: llm(13),
				},
				{
					...root,
					traceId,
					spanId: independent,
					kind: 3,
					attributes: [...llm(7), tokens("gen_ai.usage.output_tokens", 0)],
				},
			],
			[],
			project,
			ingestAuth,
		);
		const canonical = await ch.query({
			query: `SELECT observation_id, parent_observation_id, usage_invocation,
				usage_input_tokens, usage_output_tokens
				FROM ${logicalObservations("AND trace_id = {trace_id: String}", "trace-usage")}
				ORDER BY observation_id`,
			query_params: {
				organization_id: organization,
				project_id: project,
				trace_id: traceId,
			},
			clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
			format: "JSONEachRow",
		});
		const rows = await canonical.json<Record<string, unknown>>();
		expect(
			rows.map((row) => [
				row.observation_id,
				row.parent_observation_id,
				row.usage_invocation,
				row.usage_input_tokens,
				row.usage_output_tokens,
			]),
		).toEqual([
			[wrapper, root.spanId, "excluded", null, null],
			[root.spanId, null, "confirmed", "41", null],
			[childSpan.spanId, wrapper, "confirmed", "13", null],
			[independent, null, "confirmed", "7", "0"],
		]);

		const detail = await read(`traces/${traceId}`, {}, project, readAuth);
		expect(detail.trace.project_id).toBe(project);
		const absent = {
			eligible: 3,
			ambiguous: 2,
			contributing: 0,
			absent: 1,
			invalid: 0,
			duplicate: 0,
			conflict: 0,
			reported_sum: null,
		};
		const reported = { ...absent, contributing: 1, absent: 0 };
		expect(withoutReadTime(detail)).toEqual({
			schema_version: 1,
			source: "trace_derived",
			scope: "retained_trace",
			status: "available",
			observations: 4,
			excluded: 1,
			unproven: 0,
			unknown: 0,
			eligible: 3,
			ambiguous: 2,
			contributing: 1,
			input_tokens: { ...reported, reported_sum: "7" },
			output_tokens: { ...reported, reported_sum: "0" },
			cache_read_input_tokens: absent,
			cache_write_input_tokens: absent,
			reasoning_tokens: absent,
			total_tokens: absent,
		});
	},
);

integration(
	"trace usage returns no partial sums beyond the logical cap in REST detail",
	async () => {
		// Keep the cap fixture out of the SDK's first-page readback Project.
		const scope = randomUUID();
		await pool.query(
			"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Usage cap', 'usage-cap')",
			[scope, organization],
		);
		const traceId = randomBytes(16).toString("hex");
		const attributes = [
			label("openinference.span.kind", "LLM"),
			tokens("llm.token_count.total", 17),
		];
		await send([{ ...root, traceId, kind: 3, attributes }], [], scope);
		await ch.command({
			query: `INSERT INTO observations (organization_id, project_id, trace_id, observation_id, start_time)
			SELECT {organization:String}, {project:String}, {trace:String}, leftPad(toString(number + 1),16,'0'), toDateTime64('2023-11-14 22:13:21',3)
			FROM numbers({count:UInt32})`,
			query_params: {
				organization,
				project: scope,
				trace: traceId,
				count: MAX_TRACE_USAGE_OBSERVATIONS,
			},
		});
		const selectors: Record<string, string>[] = [
			{},
			{ observation_id: root.spanId },
		];
		for (const selector of selectors) {
			const detail = await read(`traces/${traceId}`, selector, scope);
			expect(detail.observations[0].usage.total_tokens.count).toBe(17);
			expect(withoutReadTime(detail)).toEqual({
				schema_version: 1,
				source: "trace_derived",
				scope: "retained_trace",
				status: "unavailable",
				reason: "budget_exceeded",
			});
		}
	},
	30000,
);

integration("reported tokens: same IDs in another Project", async () => {
	const scope = randomUUID();
	await pool.query(
		"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Usage', 'usage')",
		[scope, organization],
	);
	const traceId = randomBytes(16).toString("hex");
	const reports = [
		[project, 7],
		[scope, 11],
	] as const;
	const selectors: Record<string, string>[] = [
		{ observation_id: root.spanId },
		{ observation_ids: root.spanId },
	];
	for (const [id, count] of reports) {
		if (id === scope) await read(`traces/${traceId}`, {}, scope, readAuth, 404);
		const attributes = [
			label("openinference.span.kind", "LLM"),
			tokens("gen_ai.usage.input_tokens", count),
			label("input.value", "x".repeat(count)),
		];
		await send([{ ...root, traceId, kind: 3, attributes }], [], id);
	}
	await send(
		[
			{
				...root,
				traceId,
				kind: 3,
				attributes: [
					label("openinference.span.kind", "LLM"),
					tokens("llm.token_count.prompt", 43),
				],
			},
		],
		[],
		otherProject,
		otherAuth,
	);
	expect(
		(await read(`traces/${traceId}`, {}, otherProject, otherAuth)).trace_usage
			.input_tokens.reported_sum,
	).toBe("43");
	for (const [id, count] of reports) {
		const rows = await storedUsage(traceId, id);
		expect(rows.map((row) => row.usage_input_tokens)).toEqual([String(count)]);
		const detail = await read(`traces/${traceId}`, {}, id);
		expect(detail.trace_usage.input_tokens.reported_sum).toBe(String(count));
		expect(detail.observations[0].usage.input_tokens.count).toBe(count);
		expect(detail.observations[0].retained_text.input.retained_bytes).toBe(
			count,
		);
		for (const selector of selectors) {
			const selected = await read(`traces/${traceId}`, selector, id);
			expect(comparableDetail(selected)).toEqual(comparableDetail(detail));
		}
	}
	const path = `traces/${traceId}`;
	await read(path, {}, project, ingestAuth, 401);
	await pool.query(
		"UPDATE projects SET status = 'archived' WHERE organization_id = $1 AND id = $2",
		[organization, scope],
	);
	for (const selector of [{}, ...selectors]) {
		for (const [id, auth] of [
			[scope, readAuth],
			[project, otherAuth],
		] as const) {
			expect(await read(path, selector, id, auth, 404)).toEqual({
				code: "NOT_FOUND",
				message: "Project is not available",
			});
		}
	}
});

integration(
	"REST evidence rechecks revoked read access even with an issued cursor",
	async () => {
		const traceId = randomBytes(16).toString("hex");
		const path = `traces/${traceId}`;
		const spans = Array.from({ length: 8 }, (_, i) => ({
			...root,
			traceId,
			spanId: String(i + 1).repeat(16),
			attributes: [...root.attributes, tokens("llm.token_count.prompt", i)],
		}));
		await send(spans, [], project);
		const role = await pool.query(
			`INSERT INTO organization_actor_roles (organization_id, actor_id, role)
		 SELECT organization_id, actor_id, 'read_only' FROM actor_identities
		 WHERE organization_id = $1 AND provider_namespace = 'basic:v1' AND canonical_subject = $2
		 RETURNING actor_id`,
			[organization, reader],
		);
		expect(role.rowCount).toBe(1);
		const page = await read(path, {}, project, readerAuth);
		expect(page.trace_usage).toMatchObject({
			observations: 8,
			eligible: 0,
			unproven: 8,
		});
		expect(page.observations[0].usage.input_tokens.count).toBe(0);
		expect(page.next_cursor).toEqual(expect.any(String));
		const revoked = await pool.query(
			"DELETE FROM organization_actor_roles WHERE organization_id = $1 AND actor_id = $2",
			[organization, role.rows[0].actor_id],
		);
		expect(revoked.rowCount).toBe(1);
		const selectors: Record<string, string>[] = [
			{},
			{ cursor: page.next_cursor },
			{ observation_id: root.spanId },
			{ observation_ids: root.spanId },
		];
		for (const selector of selectors) {
			expect(await read(path, selector, project, readerAuth, 404)).toEqual({
				code: "NOT_FOUND",
				message: "Project is not available",
			});
		}
		const next = await read(path, { cursor: page.next_cursor }, project);
		expect(withoutReadTime(next)).toEqual(withoutReadTime(page));
		expect(next.observations[0].usage.input_tokens.count).toBe(7);
	},
);

integration(
	"REST evidence uses one winner after the complete legacy order, independent of insertion order",
	async () => {
		const row = await reportTokens([
			label("openinference.span.kind", "LLM"),
			tokens("llm.token_count.prompt", 37),
			label("input.value", `${"a".repeat(8191)}😀`),
		]);
		const path = `traces/${row.trace_id}`;
		const winner = {
			...row,
			span_rank: "a",
			metadata: "[]",
			otlp: '{"schema_version":1,"kind":1}',
		};
		const tied = {
			...winner,
			usage_input_tokens: "0",
			usage_output_tokens_state: "llm.token_count.completion",
			usage_output_tokens: "57",
			input_pre_clip_bytes: 8201,
		};
		const old = Object.fromEntries(
			Object.entries(winner).filter(
				([key]) =>
					!/^(usage_|retained_text_|(input|output)_(pre_clip_bytes|retained_bytes|retention_clipped))/.test(
						key,
					),
			),
		);
		const pairs = [
			[
				winner,
				{ ...tied, span_rank: "b", name: "loser", metadata: "", otlp: "" },
			],
			[winner, { ...tied, otlp: '{"schema_version":1,"kind":2}' }],
			[winner, tied],
			[tied, winner],
			[winner, { ...winner, input_pre_clip_bytes: 8201 }],
			[{ ...winner, input_pre_clip_bytes: 8201 }, winner],
			[winner, old],
		];
		const ids = pairs.map((_, i) => String(i + 2).repeat(16));
		for (const index of [0, 1]) {
			await ch.insert({
				table: "observations",
				format: "JSONEachRow",
				values: pairs.map((pair, i) => ({
					...pair[index],
					observation_id: ids[i],
				})),
			});
		}
		await ch.insert({
			table: "observations",
			format: "JSONEachRow",
			values: [
				{
					...tied,
					observation_id: ids[4],
					metadata: '[{"key":"loser","value":{"stringValue":"private"}}]',
				},
			],
		});
		const detail = await read(
			path,
			{ observation_ids: ids.join(",") },
			project,
		);
		expect(
			detail.observations.map(
				(o: { observation_id: string }) => o.observation_id,
			),
		).toEqual(ids);
		for (const [i, observation] of detail.observations.entries()) {
			expect(observation.name).toBe(root.name);
			expect(observation.otlp.kind).toBe(1);
			expect(observation.metadata.attributes).toEqual([]);
			if (i === 6) {
				expect(observation).not.toHaveProperty("usage");
				expect(observation).not.toHaveProperty("retained_text");
				continue;
			}
			const zeroWins = i === 2 || i === 3;
			expect(observation.usage.input_tokens.count).toBe(zeroWins ? 0 : 37);
			expect(observation.retained_text.input).toEqual({
				pre_clip_bytes: zeroWins ? 8201 : 8195,
				retained_bytes: 8191,
				clipped: true,
			});
		}
		const exact = await read(path, { observation_id: ids[2]! }, project);
		expect(exact.observations).toEqual([detail.observations[2]]);
		expect(withoutReadTime(exact)).toEqual(withoutReadTime(detail));
		expect(detail.trace_usage).toMatchObject({
			observations: 8,
			eligible: 7,
			unknown: 1,
			contributing: 7,
			input_tokens: { reported_sum: String(5 * 37), contributing: 7 },
			output_tokens: {
				reported_sum: String(2 * 57),
				contributing: 2,
				absent: 5,
			},
		});
	},
);

integration("reported tokens: populated replay and old inserts", async () => {
	const oldWriter = randomBytes(16).toString("hex");
	await ch.insert({
		table: "observations",
		format: "JSONEachRow",
		values: [
			{
				organization_id: organization,
				project_id: project,
				trace_id: oldWriter,
				observation_id: root.spanId,
				start_time: "2023-11-14 22:13:20.000",
				metadata: JSON.stringify([tokens("llm.token_count.total", 8)]),
			},
		],
	});
	const migration = "0016_observation_token_usage.sql";
	await statements(ch, migration);
	const ledger = await ch.query({
		query:
			"SELECT migration FROM glasshouse_schema_migrations WHERE migration = {migration:String}",
		query_params: { migration },
		format: "JSONEachRow",
	});
	expect(await ledger.json()).toEqual([{ migration }]);
	for (const id of ["legacy", oldWriter]) {
		const rows = await storedUsage(id);
		expect(rows.length).toBe(1);
		const row = rows[0]!;
		expect(row.usage_version).toBe(0);
		expect(row.usage_invocation).toBe("unknown");
		for (const field of [
			"input",
			"output",
			"cache_read_input",
			"cache_write_input",
			"reasoning",
			"total",
		]) {
			expect(row[`usage_${field}_tokens`]).toBeNull();
			expect(row[`usage_${field}_tokens_state`]).toBe("unknown");
		}
	}
	const current = await reportTokens([]);
	expect(current.usage_version).toBe(1);
	expect(current.usage_invocation).toBe("unproven");
	expect(current.usage_total_tokens).toBeNull();
	expect(current.usage_total_tokens_state).toBe("absent");
});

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
			const uppercase = await read(
				`traces/${traceId}`,
				{},
				scope.toUpperCase(),
			);
			expect(comparableDetail(uppercase)).toEqual(comparableDetail(detail));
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
		const singular = await read(targetPath, single, scope.toUpperCase());
		expect(comparableDetail(singular)).toEqual(comparableDetail(focused));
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

for (const transport of ["http", "grpc"]) {
	integration(
		`session attribution preserves official ${transport} SDK sources, occurrences and drops`,
		async () => {
			const scope = await sessionProject();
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
					session: true,
					transport,
					api: server.url.toString().replace(/\/$/, ""),
					grpc: `127.0.0.1:${grpcPort}`,
					project: scope,
					ingest_auth: readAuth,
				}),
			);
			child.stdin.end();
			const [stdout, stderr, exit] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(exit).toBe(0);
			expect(stderr.length).toBe(0);
			const ids = JSON.parse(stdout);
			const spanTokens = [
				"session_id=Span+A",
				"env=production",
				"attr.session.id=Span+A",
			];
			const resourceTokens = ["session_id=Resource+A", "env=production"];
			for (const [name, discovery, state] of [
				["span", spanTokens, "span_dot"],
				["resource", resourceTokens, "resource_underscore"],
				["span_drops", resourceTokens, "unattributed"],
				["resource_drops", spanTokens, "unattributed"],
				["duplicate", resourceTokens, "unattributed"],
			] as const) {
				const rows = await storedUsage(ids[name], scope);
				expect(rows).toHaveLength(name === "span" ? 2 : 1);
				const row = rows.find((item) => item.name === name)!;
				expect(row).toMatchObject({
					session_attribution_version: 1,
					session_attribution_state: state,
					usage_invocation: "confirmed",
					usage_input_tokens: "7",
					discovery,
				});
				const detail = JSON.parse(String(row.otlp));
				if (name === "span") {
					expect(rows.find((item) => item.name === "unrelated")).toMatchObject({
						session_attribution_version: 1,
						session_attribution_state: "unattributed",
						discovery: ["env=production"],
					});
				}
				if (name === "duplicate") {
					expect(
						detail.attributes.filter(
							(a: { key: string }) => a.key === "session.id",
						),
					).toEqual([
						label("session.id", "Duplicate"),
						label("session.id", "Duplicate"),
					]);
				}
				if (name === "span_drops")
					expect(detail.dropped_attributes_count).toBe(3);
				if (name === "resource_drops")
					expect(detail.resource.dropped_attributes_count).toBe(4);
			}
		},
		30_000,
	);
}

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
				tokens("llm.token_count.prompt", index),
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
		const tooLarge = await read(
			`traces/${id}`,
			{
				observation_ids: spans
					.slice(0, 7)
					.map((span) => span.spanId)
					.join(","),
			},
			project,
			readAuth,
			413,
		);
		expect(tooLarge).toEqual({
			code: "PAYLOAD_TOO_LARGE",
			message: "Response exceeds byte limit",
		});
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
			expect(page.trace_usage).toMatchObject({
				status: "available",
				observations: 12,
			});
			if (pages === 0) {
				expect(page.response_truncated).toBe(true);
				expect(page.next_cursor).toEqual(expect.any(String));
			}
			for (const row of page.observations) {
				expect(row.observation_id).toBe(spans[seen.size]!.spanId);
				expect(row.usage.input_tokens.count).toBe(seen.size);
				expect(row.retained_text.input).toEqual({
					pre_clip_bytes: 8193,
					retained_bytes: 8190,
					clipped: true,
				});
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

const sessionFilters = { ...windowFilter, "filter[session_id]": "Primary+A" };
function invocation(
	count: number,
	session = sessionFilters["filter[session_id]"],
) {
	return {
		...root,
		traceId: randomBytes(16).toString("hex"),
		kind: 3,
		attributes: [
			label("session.id", session),
			label("openinference.span.kind", "LLM"),
			tokens("llm.token_count.prompt", count),
		],
	};
}
async function sessionSummary(scope: string, auth = readAuth) {
	return SessionUsage.parse(
		await read("session-usage", sessionFilters, scope, auth),
	);
}

integration(
	"session usage rechecks full-history winners across physical copies",
	async () => {
		const scope = await sessionProject();
		const call = invocation(12);
		await send([call], [], scope);
		await send([call], [], scope);
		expect((await sessionSummary(scope)).input_tokens.reported_sum).toBe("12");
		await ch.command({
			query: `INSERT INTO observations SELECT * REPLACE ('!' AS span_rank, toDateTime64('2023-10-01 00:00:00',3) AS start_time)
		FROM observations WHERE organization_id={organization:String} AND project_id={scope:String} AND trace_id={trace:String}`,
			query_params: { organization, scope, trace: call.traceId },
		});
		expect(await storedUsage(call.traceId, scope)).toHaveLength(2);
		expect(await sessionSummary(scope)).toMatchObject({
			status: "no_measurement",
			observations: 0,
		});
	},
);

integration(
	"session usage withholds cross-window and cross-session nested calls",
	async () => {
		const scope = await sessionProject();
		const parent = {
			...invocation(91, "Other"),
			startTimeUnixNano: "1699999998000000001",
		};
		const child = {
			...invocation(40),
			traceId: parent.traceId,
			spanId: childSpan.spanId,
			parentSpanId: parent.spanId,
		};
		await send([parent, child, invocation(7)], [], scope);
		expect(await sessionSummary(scope)).toMatchObject({
			observations: 2,
			eligible: 2,
			ambiguous: 1,
			contributing: 1,
			input_tokens: { reported_sum: "7" },
		});
	},
);

integration(
	"session usage preserves nonlinkable ancestry without leaking siblings",
	async () => {
		const scope = await sessionProject();
		const parent = invocation(10);
		await send(
			[
				parent,
				{
					...invocation(90, "Other"),
					traceId: parent.traceId,
					spanId: childSpan.spanId,
				},
			],
			[],
			scope,
		);
		await ch.insert({
			table: "observations",
			format: "JSONEachRow",
			values: [
				{
					organization_id: organization,
					project_id: scope,
					trace_id: parent.traceId,
					observation_id: "0".repeat(16),
					parent_observation_id: parent.spanId,
					start_time: "2023-11-14 22:13:21.000",
				},
			],
		});
		expect(await sessionSummary(scope)).toMatchObject({
			status: "no_measurement",
			observations: 1,
			eligible: 1,
			ambiguous: 1,
			contributing: 0,
			input_tokens: { reported_sum: null },
		});
	},
);

async function expectSessionOverflow(scope: string) {
	expect(
		await read("session-usage", sessionFilters, scope, readAuth, 413),
	).toEqual({
		code: "PAYLOAD_TOO_LARGE",
		message: expect.any(String),
		details: { status: "unavailable", reason: "budget_exceeded" },
	});
}

integration(
	"session usage distinguishes zero, no measurement and budget exhaustion",
	async () => {
		const scope = await sessionProject();
		const call = invocation(0);
		expect(await sessionSummary(scope)).toMatchObject({
			status: "no_measurement",
			observations: 0,
			input_tokens: { reported_sum: null },
		});
		await send([call], [], scope);
		expect(await sessionSummary(scope)).toMatchObject({
			status: "available",
			contributing: 1,
			input_tokens: { reported_sum: "0" },
			total_tokens: { reported_sum: null },
		});
		await ch.command({
			query: `INSERT INTO observations (organization_id,project_id,trace_id,observation_id,start_time)
		SELECT {organization:String},{scope:String},{trace:String},leftPad(toString(number+1),16,'0'),toDateTime64('2023-10-01 00:00:00',3) FROM numbers(10000)`,
			query_params: { organization, scope, trace: call.traceId },
		});
		await expectSessionOverflow(scope);
	},
);

integration(
	"session usage bounds candidate and full-history reads",
	async () => {
		const scope = await sessionProject();
		await ch.command({
			query: `INSERT INTO observations (organization_id,project_id,trace_id,observation_id,start_time,discovery)
		SELECT {organization:String},{scope:String},leftPad(toString(number+1),32,'0'),'1111111111111111',toDateTime64('2023-11-14 22:13:20',3),['session_id=Primary+A'] FROM numbers(10000)`,
			query_params: { organization, scope },
		});
		expect(await sessionSummary(scope)).toMatchObject({
			status: "no_measurement",
			observations: 0,
			unknown: 0,
		});
		await send([invocation(8)], [], scope);
		await expectSessionOverflow(scope);
	},
);

integration(
	"session usage reauthorizes after revocation and archive",
	async () => {
		const scope = await sessionProject();
		await send([invocation(7)], [], scope);
		const role = await pool.query(
			`INSERT INTO organization_actor_roles (organization_id,actor_id,role)
		SELECT organization_id,actor_id,'read_only' FROM actor_identities WHERE organization_id=$1 AND canonical_subject=$2 AND provider_namespace='basic:v1' RETURNING actor_id`,
			[organization, reader],
		);
		expect((await sessionSummary(scope, readerAuth)).contributing).toBe(1);
		await pool.query(
			"DELETE FROM organization_actor_roles WHERE organization_id=$1 AND actor_id=$2",
			[organization, role.rows[0].actor_id],
		);
		await read("session-usage", sessionFilters, scope, readerAuth, 404);
		await pool.query(
			"UPDATE projects SET status='archived' WHERE organization_id=$1 AND id=$2",
			[organization, scope],
		);
		await read("session-usage", sessionFilters, scope, readAuth, 404);
	},
);

integration(
	"session usage follows scoped retention, restore and Project deletion",
	async () => {
		const scope = await sessionProject();
		const neighbor = await sessionProject();
		const call = invocation(7);
		await send([call], [], scope);
		await send([{ ...invocation(77), traceId: call.traceId }], [], neighbor);
		await send(
			[{ ...invocation(88), traceId: call.traceId }],
			[],
			otherProject,
			otherAuth,
		);
		const neighbors = async () => {
			expect((await sessionSummary(neighbor)).input_tokens.reported_sum).toBe(
				"77",
			);
			expect(
				(await sessionSummary(otherProject, otherAuth)).input_tokens
					.reported_sum,
			).toBe("88");
		};
		expect((await sessionSummary(scope)).input_tokens.reported_sum).toBe("7");
		const tables = ["traces", "observations"];
		const where =
			"WHERE organization_id={organization:String} AND project_id={scope:String}";
		const query_params = { organization, scope };
		// As in the discovery fixture, this is a scoped table copy, not a backup transfer.
		for (const table of tables) {
			await ch.command({
				query: `CREATE TABLE saved_session_${table} AS ${table}`,
			});
			await ch.command({
				query: `INSERT INTO saved_session_${table} SELECT * FROM ${table} ${where}`,
				query_params,
			});
		}
		const cutoff = new Date("2023-11-15T00:00:00Z");
		const batch = await selectTraceRetentionBatch(
			organization,
			scope,
			cutoff,
			2,
		);
		expect(batch).toEqual({ traceIds: [call.traceId], physicalUnits: 2 });
		await deleteTraceObservations(organization, scope, cutoff, batch.traceIds);
		await deleteTraces(organization, scope, cutoff, batch.traceIds);
		expect(await sessionSummary(scope)).toMatchObject({
			status: "no_measurement",
			observations: 0,
			input_tokens: { reported_sum: null },
		});
		await neighbors();
		for (const table of tables) {
			await ch.command({
				query: `INSERT INTO ${table} SELECT * FROM saved_session_${table} ${where}`,
				query_params,
			});
			await ch.command({ query: `DROP TABLE saved_session_${table} SYNC` });
		}
		expect((await sessionSummary(scope)).input_tokens.reported_sum).toBe("7");
		const deletion = await fetch(new URL(`/v1/projects/${scope}`, server.url), {
			method: "DELETE",
			headers: { authorization: readAuth, "content-type": "application/json" },
			body: JSON.stringify({ confirmation_name: "Session evidence" }),
		});
		expect(deletion.status).toBe(204);
		await read("session-usage", sessionFilters, scope, readAuth, 404);
		for (const table of tables) {
			const rows = await ch.query({
				query: `SELECT trace_id FROM ${table} ${where}`,
				query_params,
				format: "JSONEachRow",
			});
			expect(await rows.json()).toEqual([]);
		}
		await neighbors();
	},
	30000,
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
