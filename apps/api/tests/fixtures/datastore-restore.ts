import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import { ch, closeClickHouseClient } from "../../src/db/clickhouse";
import { applyClickHouseMigrations } from "../../src/db/clickhouse-migrate";
import { migrate } from "../../src/db/migrate";
import { metricIdentityKey } from "../../src/db/metric-identity";
import { pgPool } from "../../src/db/postgres";
import { externalEvidence } from "../../src/db/external-evaluation-runs";
import { prepareExternalExportPage } from "../../src/db/external-export";

// Only invoked explicitly by the disposable CI restore projects, never a unit test.
assert.equal(process.env.BACKUP_RESTORE_APPLICATION_FIXTURE, "1");
const mode = process.argv[2];
assert.ok(mode === "seed" || mode === "verify");
const organizationId = "00000000-0000-4000-8000-000000000001";
const projectId = "43000000-0000-4000-8000-000000000002";
const traceId = "43000000000040008000000000000003";
const physicalLogId = "43000000-0000-4000-8000-000000000005";
const reporter = {
	organizationId,
	actorId: "43000000-0000-4000-8000-000000000006",
	actor: "evidence-fixture",
};
const exporter = {
	organizationId,
	actorId: "43000000-0000-4000-8000-000000000007",
	actor: "export-fixture",
};
const trial = { arm: "control", item_key: "case-1", trial_index: 0 };
const reference = { trace_id: traceId, observation_id: "4300000000000004" };
const scores = [{ name: "exact", type: "boolean" as const, value: false }];
const evidence = (op: Parameters<typeof externalEvidence>[3]) =>
	externalEvidence(pgPool(), reporter, { project_id: projectId }, op);
const logBody = {
	kvlistValue: {
		values: [
			{
				key: "restore-fixture",
				value: { intValue: "9223372036854775807" },
			},
		],
	},
};

async function logIdentity() {
	const client = await pgPool().connect();
	try {
		const key = await metricIdentityKey(client, organizationId, projectId);
		const wire = JSON.stringify({
			resourceLogs: [
				{
					scopeLogs: [
						{
							logRecords: [
								{ timeUnixNano: "1793318400123456789", body: logBody },
							],
						},
					],
				},
			],
		});
		const digest = createHash("sha256")
			.update(`otlp-logs-wire-v1\0${organizationId}\0${projectId}\0json\0`)
			.update(wire)
			.digest("hex");
		return createHmac("sha256", key)
			.update(`logs-record-v2:${digest}:0`)
			.digest("hex");
	} finally {
		client.release();
	}
}

try {
	await Promise.all([migrate(), applyClickHouseMigrations()]);
	if (mode === "seed") {
		await pgPool().query(
			"INSERT INTO projects (id, organization_id, name, slug) VALUES ($1, $2, 'Datastore upgrade fixture', 'datastore-upgrade-fixture')",
			[projectId, organizationId],
		);
		await pgPool().query("INSERT INTO actors(id) VALUES($1)", [
			reporter.actorId,
		]);
		await pgPool().query(
			"INSERT INTO actor_identities(organization_id,actor_id,provider_namespace,canonical_subject) VALUES($1,$2,'basic:v1',$3)",
			[organizationId, reporter.actorId, reporter.actor],
		);
		await pgPool().query(
			"INSERT INTO organization_actor_roles(organization_id,actor_id,role) VALUES($1,$2,'user')",
			[organizationId, reporter.actorId],
		);
		const receipt = await evidence({
			kind: "create",
			key: "create",
			input: {
				manifest: {
					version: "external.v1",
					runner: "synthetic",
					scorer: "exact",
					host: "local",
					model: "m1",
					options: "defaults",
					corpus: "set",
					revision: "v1",
					protocol: "p1",
					arms: [{ arm: trial.arm, build: "v1" }],
					items: [{ item_key: trial.item_key, category: "basic" }],
					definitions: [{ name: "exact", type: "boolean" }],
				},
				cells: [trial],
			},
		});
		assert.ok("run" in receipt);
		await evidence({
			kind: "append",
			key: "batch",
			id: receipt.run.id,
			attempts: [
				{
					...trial,
					attempt_index: 0,
					outcome: "measured",
					scores,
					trace: reference,
				},
			],
		});
		await evidence({
			kind: "seal",
			key: "seal",
			id: receipt.run.id,
			mode: "complete",
		});
		await pgPool().query("INSERT INTO actors(id) VALUES($1)", [
			exporter.actorId,
		]);
		await pgPool().query(
			"INSERT INTO actor_identities(organization_id,actor_id,provider_namespace,canonical_subject) VALUES($1,$2,'basic:v1',$3)",
			[organizationId, exporter.actorId, exporter.actor],
		);
		await pgPool().query(
			"INSERT INTO organization_actor_roles(organization_id,actor_id,role) VALUES($1,$2,'admin')",
			[organizationId, exporter.actorId],
		);
		await prepareExternalExportPage(
			pgPool(),
			exporter,
			{ project_id: projectId, run_id: receipt.run.id, history: "all" },
			{ cursor: null, limit: 1 },
		);
		await ch().insert({
			table: "traces",
			format: "JSONEachRow",
			values: [
				{
					trace_id: traceId,
					organization_id: organizationId,
					project_id: projectId,
					name: "datastore-upgrade-fixture",
					start_time: "2026-10-30 00:00:00.123",
					input_text: "restore-fixture",
					metadata: '{"fixture":true}',
				},
			],
		});
		await ch().insert({
			table: "observations",
			format: "JSONEachRow",
			values: [
				{
					observation_id: "4300000000000004",
					trace_id: traceId,
					organization_id: organizationId,
					project_id: projectId,
					type: "span",
					name: "datastore-upgrade-fixture",
					start_time: "2026-10-30 00:00:00.123",
					input_text: "restore-fixture",
				},
			],
		});
		await ch().insert({
			table: "logs",
			format: "JSONEachRow",
			values: [
				{
					log_id: await logIdentity(),
					physical_row_id: physicalLogId,
					organization_id: organizationId,
					project_id: projectId,
					time_unix_nano: "1793318400123456789",
					observed_time_unix_nano: "1793318400987654321",
					ingested_time_unix_nano: "1793318401000000000",
					trace_id: traceId,
					span_id: "4300000000000004",
					severity_number: 13,
					severity_text: "WARN",
					body: JSON.stringify(logBody),
				},
			],
		});
	} else {
		const project = await pgPool().query(
			"SELECT name FROM projects WHERE id = $1 AND organization_id = $2",
			[projectId, organizationId],
		);
		assert.equal(project.rows[0]?.name, "Datastore upgrade fixture");
		const external = await evidence({ kind: "list" });
		assert.ok("items" in external && external.items.length === 1);
		const run = external.items[0]!;
		assert.ok("id" in run && run.state === "sealed_complete");
		const prepared = await pgPool().query(
			"SELECT actor_id FROM external_export_page_audit_events WHERE organization_id=$1 AND project_id=$2 AND run_id=$3",
			[organizationId, projectId, run.id],
		);
		assert.deepEqual(prepared.rows, [{ actor_id: exporter.actorId }]);
		const page = await evidence({ kind: "trials", id: run.id });
		assert.ok("items" in page && page.items.length === 1);
		const cell = page.items[0]!;
		assert.ok("attempts" in cell && cell.attempts.length === 1);
		const attempt = cell.attempts[0]!;
		assert.equal(attempt.reported_by_actor_id, reporter.actorId);
		assert.deepEqual(attempt.scores, scores);
		assert.deepEqual(attempt.trace, reference);
		const replay = await evidence({
			kind: "append",
			key: "batch",
			id: run.id,
			attempts: [
				{
					...trial,
					attempt_index: 0,
					outcome: "measured",
					scores,
					trace: reference,
				},
			],
		});
		assert.ok("attempt_ids" in replay && replay.replayed);
		assert.deepEqual(replay.attempt_ids, [attempt.id]);
		for (const table of ["traces", "observations"]) {
			const result = await ch().query({
				query: `SELECT count() AS count FROM ${table} WHERE trace_id = {trace:String} AND organization_id = {org:String} AND project_id = {project:String} AND input_text = 'restore-fixture'`,
				query_params: {
					trace: traceId,
					org: organizationId,
					project: projectId,
				},
				format: "JSONEachRow",
			});
			assert.equal(
				Number((await result.json<{ count: string }>())[0].count),
				1,
			);
		}
		const logId = await logIdentity();
		const logs = await ch().query({
			query:
				"SELECT toString(physical_row_id) AS physical_row_id, toString(time_unix_nano) AS time, toString(observed_time_unix_nano) AS observed, body FROM logs WHERE organization_id = {org:String} AND project_id = {project:String} AND log_id = {logId:String}",
			query_params: { org: organizationId, project: projectId, logId },
			format: "JSONEachRow",
		});
		const restored = await logs.json<{
			physical_row_id: string;
			time: string;
			observed: string;
			body: string;
		}>();
		assert.equal(restored.length, 1);
		assert.equal(restored[0].physical_row_id, physicalLogId);
		assert.equal(restored[0].time, "1793318400123456789");
		assert.equal(restored[0].observed, "1793318400987654321");
		assert.deepEqual(JSON.parse(restored[0].body), {
			kvlistValue: {
				values: [
					{
						key: "restore-fixture",
						value: { intValue: "9223372036854775807" },
					},
				],
			},
		});
		// Re-run both production runners with restored ledgers/checksums in place.
		await Promise.all([migrate(), applyClickHouseMigrations()]);
		assert.equal(await logIdentity(), logId);
		const postgresCount = await pgPool().query(
			"SELECT count(*) FROM pgmigrations",
		);
		assert.equal(
			Number(postgresCount.rows[0].count),
			readdirSync(
				new URL("../../../../infra/db/migrations/", import.meta.url),
			).filter((name) => name.endsWith(".sql")).length,
		);
		await pgPool().query("ANALYZE");
	}
} finally {
	await Promise.all([pgPool().end(), closeClickHouseClient()]);
}
