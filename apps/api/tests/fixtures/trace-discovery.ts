// Run from apps/api in the private devcontainer. No inherited API or browser target.
import { randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bootstrapAuthorization } from "../../src/db/bootstrap-authorization.js";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate.js";
import {
	LocalCredentialStore,
	provisionLocalBootstrap,
} from "../../src/db/local-credentials.js";
import { migrate } from "../../src/db/migrate.js";
import { valkey } from "../../src/db/valkey.js";
import { _resetForTests as resetPubSub } from "../../src/db/valkey-pubsub.js";
import { _resetForTests as resetEventBus } from "../../src/lib/event-bus.js";
import { otlpDisposableDatastores } from "../helpers/otlp-disposable-datastores.js";

const database = `otlp_extension_${randomUUID().replaceAll("-", "")}`;
const config = otlpDisposableDatastores(process.env, database);
const admin = new Pool({ connectionString: config.postgresAdminUrl });
const chAdmin = createClient(config.clickhouseAdminOptions);
const pool = new Pool({ connectionString: config.postgresUrl });
const secret = () => randomBytes(32).toString("base64url");
const origin = "http://localhost:5173";
const organization = randomUUID();
const project = "00000000-0000-4000-8000-000000000001";
const username = "synthetic-cli";
const password = secret();
const localUser = "synthetic-admin";
const localPassword = secret();
const runtime = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	GLASSHOUSE_CONTAINER_NETWORK: "1",
};
const stores = {
	DATABASE_URL: config.postgresUrl,
	CLICKHOUSE_DB: database,
	CLICKHOUSE_URL: config.clickhouseOptions.url,
	CLICKHOUSE_USER: config.clickhouseOptions.username,
	CLICKHOUSE_PASSWORD: config.clickhouseOptions.password,
};

async function run(cmd: string[], cwd: string, env: NodeJS.ProcessEnv) {
	const child = Bun.spawn(cmd, {
		cwd,
		env: { ...runtime, ...env },
		stdout: "inherit",
		stderr: "inherit",
	});
	if ((await child.exited) !== 0)
		throw new Error(`Check failed: ${cmd.at(-1)}`);
}

async function capture() {
	await pool.query(
		"WITH o AS (INSERT INTO organizations (id,name,slug,default_project_id) VALUES ($1,'Synthetic','synthetic',$2) RETURNING id) INSERT INTO projects (id,name,slug,organization_id) SELECT $2,'Default Project','default',id FROM o",
		[organization, randomUUID()],
	);
	await pool.query(
		"INSERT INTO projects (organization_id,id,name,slug) VALUES ($1,$2,'E2E Project','e2e-project')",
		[organization, project],
	);
	const token = secret();
	await provisionLocalBootstrap(pool, organization, token);
	await new LocalCredentialStore(pool, organization).bootstrap({
		username: localUser,
		password: localPassword,
		token,
	});
	delete process.env.VALKEY_PUBSUB_URL;
	delete process.env.VALKEY_URL;
	Object.assign(process.env, stores, {
		VALKEY_HOST: "valkey",
		VALKEY_PORT: "6379",
		GLASSHOUSE_DEFAULT_ORGANIZATION_ID: organization,
		GLASSHOUSE_PUBLIC_ORIGIN: origin,
		GLASSHOUSE_BASIC_AUTH_CREDENTIALS: JSON.stringify([
			{ username, password, organization_id: organization },
		]),
		GLASSHOUSE_REDACT_INPUT: "false",
		GLASSHOUSE_REDACT_KEYS: "",
		GLASSHOUSE_AUTH_BOOTSTRAP_MODE: "basic",
		GLASSHOUSE_BOOTSTRAP_OWNER_USERNAME: username,
	});
	await bootstrapAuthorization();
	const { createApiApp } = await import("../../src/index.js");
	const app = createApiApp({ webDirectory: "../web/dist" });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 5173,
		fetch: app.fetch,
	});
	try {
		await run(
			[
				"bun",
				"run",
				"test:e2e",
				"tests/e2e/sse-live.spec.ts",
				"--output=../../node_modules/.cache/trace-playwright",
				"-g",
				"Logical trace readback",
			],
			"../web",
			{
				TRACE_CAPTURE: "1",
				UI_USERNAME: username,
				UI_PASSWORD: password,
				E2E_LOCAL_USERNAME: localUser,
				E2E_LOCAL_PASSWORD: localPassword,
				E2E_API_BASE: origin,
			},
		);
	} finally {
		server.stop(true);
		resetEventBus();
		resetPubSub();
		valkey().disconnect();
		const { closeClickHouseClient } = await import(
			"../../src/db/clickhouse.js"
		);
		const { pgPool, authenticationPool } = await import(
			"../../src/db/postgres.js"
		);
		await Promise.all([
			closeClickHouseClient(),
			pgPool().end(),
			authenticationPool().end(),
		]);
	}
}

let pgCreated = false;
let chCreated = false;
try {
	await admin.query(`CREATE DATABASE ${database}`);
	pgCreated = true;
	await chAdmin.command({ query: `CREATE DATABASE ${database}` });
	chCreated = true;
	await migrate({ DATABASE_URL: config.postgresUrl });
	await applyClickHouseMigrations(
		createClient(config.clickhouseOptions),
		async (run) => run(),
	);
	if (Bun.argv.includes("--stores")) {
		for (const test of [
			"clickhouse-schema",
			"organization-usage-clickhouse",
			"legacy-trace-payload-upgrade",
			"trace-payload-bounds-real",
			"session-usage",
			"session-usage-route",
		]) {
			await run(
				["bun", "--no-env-file", "test", `tests/integration/${test}.test.ts`],
				".",
				{
					...stores,
					LOG_LEVEL: "error",
					UI_USERNAME: username,
					UI_PASSWORD: password,
				},
			);
		}
	} else await capture();
} finally {
	await pool.end();
	try {
		if (chCreated)
			await chAdmin.command({ query: `DROP DATABASE ${database} SYNC` });
	} finally {
		await chAdmin.close();
		if (pgCreated) await admin.query(`DROP DATABASE ${database}`);
		await admin.end();
	}
}
