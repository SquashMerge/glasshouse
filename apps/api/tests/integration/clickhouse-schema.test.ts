import { afterAll, describe, expect, it } from "bun:test";
import { createClient } from "@clickhouse/client";
import { clickhouseUrl } from "../../src/db/clickhouse";

const client = createClient({
	url: clickhouseUrl(),
	database: process.env.CLICKHOUSE_DB ?? "glasshouse",
	username: process.env.CLICKHOUSE_USER ?? "glasshouse",
	password: process.env.CLICKHOUSE_PASSWORD ?? "",
});

async function values(query: string): Promise<string[]> {
	const result = await client.query({ query, format: "JSONEachRow" });
	const rows = (await result.json()) as Array<{ name: string }>;
	return rows.map((row) => row.name);
}

afterAll(async () => {
	await client.close();
});

describe("ClickHouse schema integration", () => {
	it("has the tenancy-scoped trace and observation tables", async () => {
		const tables = await values(
			"SELECT name FROM system.tables WHERE database = currentDatabase() AND name IN ('traces', 'observations') ORDER BY name",
		);
		expect(tables).toEqual(["observations", "traces"]);

		const traceColumns = await values(
			"SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'traces' ORDER BY position",
		);
		expect(traceColumns).toEqual([
			"trace_id",
			"organization_id",
			"project_id",
			"name",
			"start_time",
			"end_time",
			"duration_ms",
			"status",
			"user_id",
			"session_id",
			"agent_id",
			"agent_version",
			"env",
			"tags",
			"input_text",
			"output_text",
			"scores_summary",
			"metadata",
			"input_retained_truncated",
			"output_retained_truncated",
			"start_time_unix_nano",
			"end_time_unix_nano",
			"duration_nano",
			"precise_duration_ms",
			"span_rank",
		]);

		const observationColumns = await values(
			"SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'observations' ORDER BY position",
		);
		expect(observationColumns).toEqual([
			"observation_id",
			"trace_id",
			"organization_id",
			"project_id",
			"parent_observation_id",
			"type",
			"name",
			"start_time",
			"end_time",
			"duration_ms",
			"status",
			"model",
			"input_text",
			"output_text",
			"metadata",
			"input_retained_truncated",
			"output_retained_truncated",
			"start_time_unix_nano",
			"end_time_unix_nano",
			"duration_nano",
			"precise_duration_ms",
			"otlp",
			"span_rank",
			"discovery",
			"usage_version",
			"usage_invocation",
			"usage_input_tokens",
			"usage_input_tokens_state",
			"usage_output_tokens",
			"usage_output_tokens_state",
			"usage_cache_read_input_tokens",
			"usage_cache_read_input_tokens_state",
			"usage_cache_write_input_tokens",
			"usage_cache_write_input_tokens_state",
			"usage_reasoning_tokens",
			"usage_reasoning_tokens_state",
			"usage_total_tokens",
			"usage_total_tokens_state",
			"retained_text_version",
			"input_pre_clip_bytes",
			"input_retained_bytes",
			"input_retention_clipped",
			"output_pre_clip_bytes",
			"output_retained_bytes",
			"output_retention_clipped",
			"session_attribution_version",
			"session_attribution_state",
		]);
	});

	it("checks session attribution version, source and exact discovery projection", async () => {
		const row = {
			organization_id: crypto.randomUUID(),
			project_id: crypto.randomUUID(),
			trace_id: "synthetic",
			observation_id: "session",
			start_time: "2026-07-31 00:00:00.000",
		};
		const insert = (fields: object) =>
			client.insert({
				table: "observations",
				format: "JSONEachRow",
				values: [{ ...row, ...fields }],
			});
		const token = "session_id=A";
		const attr = "attr.session.id=A";
		const attested = {
			session_attribution_version: 1,
			session_attribution_state: "span_dot",
			discovery: [token, attr],
		};
		for (const invalid of [
			{ session_attribution_version: 0 },
			{
				session_attribution_version: 0,
				session_attribution_state: "unattributed",
			},
			{ session_attribution_version: 2 },
			{ session_attribution_state: "unknown" },
			{ session_attribution_state: "resource_dot" },
			{ session_attribution_state: "resource_underscore" },
			{ session_attribution_state: "span_underscore" },
			{ discovery: [] },
			{ discovery: [attr] },
			{ discovery: [token] },
			{ discovery: [token, token, attr] },
			{ discovery: [token, "session_id=", attr] },
			{ discovery: [token, attr, attr] },
			{ discovery: [token, attr, "attr.session.id="] },
			{ discovery: [token, "attr.session.id=a"] },
			...["", "a b", "a\n", "a=b", "界", "a".repeat(129)].map((value) => ({
				discovery: [`session_id=${value}`, `attr.session.id=${value}`],
			})),
		]) {
			await expect(insert({ ...attested, ...invalid })).rejects.toThrow(
				/observation_session_attribution_bounds/,
			);
		}
		await expect(insert({ session_attribution_version: 1 })).rejects.toThrow(
			/observation_session_attribution_bounds/,
		);
		await expect(
			insert({ ...attested, session_attribution_state: "invented" }),
		).rejects.toThrow(/Enum|enum/);
		await insert({ discovery: [token, attr] });
		await insert({ ...attested, session_attribution_state: "unattributed" });
		const value = "A_.:@/+-".padEnd(128, "z");
		await insert({
			...attested,
			discovery: [
				`attr.session.id=${value}`,
				"env=test",
				`session_id=${value}`,
			],
		});
	});

	it("rejects partial, unversioned or contradictory retained text evidence", async () => {
		const observation = {
			organization_id: crypto.randomUUID(),
			project_id: crypto.randomUUID(),
			trace_id: "synthetic",
			observation_id: "retained",
			start_time: "2026-07-31 00:00:00.000",
			retained_text_version: 1,
			input_text: "界",
			input_pre_clip_bytes: 3,
			input_retained_bytes: 3,
			input_retention_clipped: false,
		};
		for (const invalid of [
			{ retained_text_version: 0 },
			{ retained_text_version: 2 },
			{ input_pre_clip_bytes: null },
			{ input_retained_bytes: null },
			{ input_retention_clipped: null },
			{ input_pre_clip_bytes: 4 },
			{ input_retained_bytes: 1, input_pre_clip_bytes: 1 },
			{ input_retained_truncated: true },
			{
				input_retained_truncated: true,
				input_retention_clipped: true,
				input_pre_clip_bytes: 8193,
			},
			{ output_pre_clip_bytes: 0 },
		]) {
			await expect(
				client.insert({
					table: "observations",
					format: "JSONEachRow",
					values: [{ ...observation, ...invalid }],
				}),
			).rejects.toThrow(/observation_retained_text_bounds/);
		}
	});

	it("rejects unsafe, unversioned or contradictory token evidence", async () => {
		const observation = {
			organization_id: crypto.randomUUID(),
			project_id: crypto.randomUUID(),
			trace_id: "synthetic",
			observation_id: "usage",
			start_time: "2026-07-31 00:00:00.000",
			usage_version: 1,
			usage_invocation: "unproven",
			usage_input_tokens_state: "absent",
			usage_output_tokens_state: "absent",
			usage_cache_read_input_tokens_state: "absent",
			usage_cache_write_input_tokens_state: "absent",
			usage_reasoning_tokens_state: "absent",
			usage_total_tokens_state: "llm.token_count.total",
			usage_total_tokens: 0,
		};
		for (const invalid of [
			{ usage_version: 0 },
			{ usage_version: 2 },
			{ usage_invocation: "unknown" },
			{ usage_output_tokens_state: "unknown" },
			{ usage_input_tokens: 0 },
			{ usage_total_tokens: null },
			{ usage_total_tokens: "9007199254740992" },
			{ usage_total_tokens_state: "conflict" },
		]) {
			await expect(
				client.insert({
					table: "observations",
					format: "JSONEachRow",
					values: [{ ...observation, ...invalid }],
				}),
			).rejects.toThrow(/observation_token_usage_bounds/);
		}
	});

	it("rejects trace and observation inserts without a complete tenant scope", async () => {
		await expect(
			client.insert({
				table: "traces",
				format: "JSONEachRow",
				values: [
					{
						trace_id: "trace-without-organization",
						organization_id: "",
						project_id: "11111111-1111-4111-8111-111111111111",
						name: "invalid-trace",
						start_time: "2026-07-31 00:00:00.000",
						end_time: null,
						duration_ms: null,
						status: "ok",
						user_id: "",
						session_id: "",
						agent_id: "",
						agent_version: "",
						env: "test",
						tags: [],
						input_text: "",
						output_text: "",
						scores_summary: "",
						metadata: "",
					},
				],
			}),
		).rejects.toThrow(/traces_tenant_scope_required/);

		await expect(
			client.insert({
				table: "observations",
				format: "JSONEachRow",
				values: [
					{
						observation_id: "observation-without-project",
						trace_id: "trace-without-project",
						organization_id: "00000000-0000-4000-8000-000000000001",
						project_id: "",
						parent_observation_id: null,
						type: "span",
						name: "invalid-observation",
						start_time: "2026-07-31 00:00:00.000",
						end_time: null,
						duration_ms: null,
						status: "ok",
						model: null,
						input_text: "",
						output_text: "",
						metadata: "",
					},
				],
			}),
		).rejects.toThrow(/observations_tenant_scope_required/);
	});

	it("rejects oversized retained trace and observation payloads at storage time", async () => {
		const oversizedText = "界".repeat(3_000);
		const oversizedMetadata = "界".repeat(6_000);
		await expect(
			client.insert({
				table: "traces",
				format: "JSONEachRow",
				values: [
					{
						trace_id: "trace-oversized-retained-text",
						organization_id: "00000000-0000-4000-8000-000000000001",
						project_id: "11111111-1111-4111-8111-111111111111",
						name: "oversized-trace",
						start_time: "2026-07-31 00:00:00.000",
						end_time: null,
						duration_ms: null,
						status: "ok",
						user_id: "",
						session_id: "",
						agent_id: "",
						agent_version: "",
						env: "test",
						tags: [],
						input_text: oversizedText,
						output_text: "",
						scores_summary: "",
						metadata: "",
					},
				],
			}),
		).rejects.toThrow(/traces_retained_payload_bounds/);

		await expect(
			client.insert({
				table: "observations",
				format: "JSONEachRow",
				values: [
					{
						observation_id: "observation-oversized-metadata",
						trace_id: "trace-oversized-metadata",
						organization_id: "00000000-0000-4000-8000-000000000001",
						project_id: "11111111-1111-4111-8111-111111111111",
						parent_observation_id: null,
						type: "span",
						name: "oversized-observation",
						start_time: "2026-07-31 00:00:00.000",
						end_time: null,
						duration_ms: null,
						status: "ok",
						model: null,
						input_text: "",
						output_text: "",
						metadata: oversizedMetadata,
					},
				],
			}),
		).rejects.toThrow(/observations_retained_payload_bounds/);
	});

	it("enforces discovery label bounds at storage time", async () => {
		for (const discovery of [Array(13).fill("env=test"), ["x".repeat(161)]]) {
			await expect(
				client.insert({
					table: "observations",
					format: "JSONEachRow",
					values: [
						{
							organization_id: crypto.randomUUID(),
							project_id: crypto.randomUUID(),
							trace_id: "synthetic",
							observation_id: "bounded",
							start_time: "2026-07-31 00:00:00.000",
							discovery,
						},
					],
				}),
			).rejects.toThrow(/discovery_bounds/);
		}
	});

	it("has every expected data-skipping index", async () => {
		const indices = await values(
			"SELECT name FROM system.data_skipping_indices WHERE database = currentDatabase() AND table IN ('traces', 'observations') ORDER BY name",
		);
		expect(indices).toEqual([
			"idx_agent",
			"idx_discovery",
			"idx_env",
			"idx_input_text",
			"idx_obs_input_text",
			"idx_obs_output_text",
			"idx_obs_status",
			"idx_obs_trace_id",
			"idx_obs_type",
			"idx_output_text",
			"idx_session",
			"idx_status",
			"idx_tags",
			"idx_trace_lookup",
			"idx_user",
		]);
	});
});
