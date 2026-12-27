import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
	Score,
	ScoreCreate,
	ScoreListQuery,
	ScorePresence,
} from "../schemas/scores.js";
import {
	type ActiveAuthorizedProjectScope,
	withActiveAuthorizedProjectLock,
} from "../tenancy.js";
import { ch } from "./clickhouse.js";

type Scope = ActiveAuthorizedProjectScope;
type Row = {
	id: string;
	project_id: string;
	writer_id: string;
	trace_id: string;
	observation_id: string | null;
	name: string;
	evaluator_name: string;
	evaluator_version: string;
	numeric_value: number | null;
	boolean_value: boolean | null;
	categorical_value: string | null;
	created_at: Date;
};
const columns = `id, project_id, writer_id, trace_id, observation_id, name, evaluator_name,
	evaluator_version, numeric_value, boolean_value, categorical_value, created_at`;

function present(row: Row): Score {
	return {
		id: row.id,
		project_id: row.project_id,
		writer_id: row.writer_id,
		source: "api",
		created_at: row.created_at.toISOString(),
		name: row.name,
		evaluator: { name: row.evaluator_name, version: row.evaluator_version },
		target:
			row.observation_id === null
				? { type: "trace", trace_id: row.trace_id }
				: {
						type: "observation",
						trace_id: row.trace_id,
						observation_id: row.observation_id,
					},
		value:
			row.numeric_value !== null
				? { type: "numeric", value: row.numeric_value }
				: row.boolean_value !== null
					? { type: "boolean", value: row.boolean_value }
					: { type: "categorical", value: row.categorical_value! },
	};
}

export function getApiScore(db: Pool, scope: Scope, id: string) {
	return withActiveAuthorizedProjectLock(
		db,
		scope,
		async (client) => {
			const { rows } = await client.query<Row>(
				`SELECT ${columns} FROM api_scores WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
				[scope.organizationId, scope.projectId, id],
			);
			return rows[0] ? present(rows[0]) : null;
		},
		"product_read",
	);
}

export function getApiScorePresence(
	db: Pool,
	scope: Scope,
	traceId: string,
	observationIds: string[],
) {
	return withActiveAuthorizedProjectLock(
		db,
		scope,
		async (client) => {
			// LATERAL with LIMIT keeps each probe independent of other targets' history.
			const { rows } = await client.query<ScorePresence>(
				`SELECT EXISTS (
					SELECT 1 FROM api_scores
					WHERE organization_id=$1 AND project_id=$2 AND trace_id=$3 AND observation_id IS NULL
				) AS trace_has_scores, ARRAY(
					SELECT requested.id FROM unnest($4::text[]) AS requested(id)
					CROSS JOIN LATERAL (
						SELECT 1 FROM api_scores
						WHERE organization_id=$1 AND project_id=$2 AND trace_id=$3 AND observation_id=requested.id
						LIMIT 1
					) AS hit
				) AS observation_ids`,
				[scope.organizationId, scope.projectId, traceId, observationIds],
			);
			return rows[0]!;
		},
		"product_read",
	);
}

export function listApiScores(db: Pool, scope: Scope, query: ScoreListQuery) {
	const { cursor, limit = "50", ...filters } = query;
	const size = Number(limit);
	// The checksum detects mismatched traversal, not authority. Derive the
	// microsecond boundary from the immutable row, not a JS Date or user time.
	function cursorFor(id: string) {
		const binding = createHash("sha256")
			.update(JSON.stringify([scope.organizationId, filters, id]))
			.digest("base64url");
		return `${id}.${binding}`;
	}
	return withActiveAuthorizedProjectLock(
		db,
		scope,
		async (client) => {
			const params = [scope.organizationId, scope.projectId];
			const where = ["organization_id=$1", "project_id=$2"];
			for (const [column, value] of Object.entries({
				trace_id: filters.trace_id,
				observation_id: filters.observation_id,
				name: filters.name,
				evaluator_name: filters.evaluator,
				evaluator_version: filters.evaluator_version,
			})) {
				if (value !== undefined) where.push(`${column}=$${params.push(value)}`);
			}
			if (filters.target_type)
				where.push(
					filters.target_type === "trace"
						? "observation_id IS NULL"
						: "observation_id IS NOT NULL",
				);
			if (cursor) {
				const id = cursor.slice(0, 36);
				if (cursor !== cursorFor(id)) return null;
				// Include the boundary so we can reject an absent or out-of-scope
				// row instead of reporting a successful empty final page.
				where.push(
					`(created_at, id) <= (SELECT created_at, id FROM api_scores WHERE ${where.join(" AND ")} AND id=$${params.push(id)})`,
				);
			}
			const { rows } = await client.query<Row>(
				`SELECT ${columns} FROM api_scores WHERE ${where.join(" AND ")}
			ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1}`,
				[...params, size + 1 + (cursor ? 1 : 0)],
			);
			if (cursor && rows.shift()?.id !== cursor.slice(0, 36)) return null;
			return {
				items: rows.slice(0, size).map(present),
				next_cursor: rows.length > size ? cursorFor(rows[size - 1]!.id) : null,
			};
		},
		"product_read",
	);
}

async function targetVisible(scope: Scope, target: ScoreCreate["target"]) {
	const parent = `organization_id={org:String} AND project_id={project:String} AND trace_id={trace:String}`;
	const observation =
		target.type === "observation" ? target.observation_id : null;
	const query = `SELECT 1 FROM traces WHERE ${parent}
		${observation ? `AND EXISTS (SELECT 1 FROM observations WHERE ${parent} AND observation_id={span:String} LIMIT 1)` : ""}
		LIMIT 1`;
	const signal = AbortSignal.timeout(3000);
	for (const delay of [0, 50, 150]) {
		if (delay) await Bun.sleep(delay);
		signal.throwIfAborted();
		const result = await ch().query({
			query,
			query_params: {
				org: scope.organizationId,
				project: scope.projectId,
				trace: target.trace_id,
				...(observation && { span: observation }),
			},
			format: "JSONEachRow",
			abort_signal: signal,
			clickhouse_settings: { max_execution_time: 2 },
		});
		const close = () => result.close();
		signal.addEventListener("abort", close, { once: true });
		try {
			if (signal.aborted) close();
			const rows = await result.json();
			signal.throwIfAborted();
			if (rows.length) return true;
		} finally {
			signal.removeEventListener("abort", close);
		}
	}
	return false;
}

function sameIntent(saved: Score, input: ScoreCreate) {
	return (
		saved.name === input.name &&
		saved.evaluator.name === input.evaluator.name &&
		saved.evaluator.version === input.evaluator.version &&
		saved.value.type === input.value.type &&
		saved.value.value === input.value.value &&
		saved.target.trace_id === input.target.trace_id &&
		saved.target.type === input.target.type &&
		(saved.target.type === "trace" ||
			(input.target.type === "observation" &&
				saved.target.observation_id === input.target.observation_id))
	);
}

export async function recordApiScore(
	db: Pool,
	scope: Scope,
	input: ScoreCreate,
	key: string,
) {
	const identity = [
		scope.organizationId,
		scope.projectId,
		scope.actorId,
		createHash("sha256").update(key).digest(),
	];
	async function replay(client: PoolClient) {
		const { rows } = await client.query<Row>(
			`SELECT ${columns} FROM api_scores WHERE organization_id=$1 AND project_id=$2 AND writer_id=$3 AND key_digest=$4`,
			identity,
		);
		if (!rows[0]) return null;
		const score = present(rows[0]);
		return sameIntent(score, input)
			? { status: 200 as const, score }
			: { status: 409 as const };
	}
	const previous = await withActiveAuthorizedProjectLock(
		db,
		scope,
		replay,
		"curation_write",
	);
	if (previous) return previous;

	// No membership/Project locks during ClickHouse I/O. Another writer may
	// commit this key in the gap, even if our lookup misses or times out.
	const visible = await targetVisible(scope, input.target).catch(() => null);
	return withActiveAuthorizedProjectLock(
		db,
		scope,
		async (client) => {
			const concurrent = await replay(client);
			if (concurrent) return concurrent;
			if (visible === null) return { status: 503 as const };
			if (!visible) return { status: 404 as const };
			const { target, name, evaluator, value } = input;
			const { rows } = await client.query<Row>(
				`INSERT INTO api_scores (organization_id, project_id, writer_id, key_digest, trace_id, observation_id,
				name, evaluator_name, evaluator_version, numeric_value, boolean_value, categorical_value)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${columns}`,
				[
					...identity,
					target.trace_id,
					target.type === "observation" ? target.observation_id : null,
					name,
					evaluator.name,
					evaluator.version,
					value.type === "numeric" ? value.value : null,
					value.type === "boolean" ? value.value : null,
					value.type === "categorical" ? value.value : null,
				],
			);
			return { status: 201 as const, score: present(rows[0]!) };
		},
		"curation_write",
	);
}
