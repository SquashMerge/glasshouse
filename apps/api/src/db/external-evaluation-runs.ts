import { createHash } from "node:crypto";
import { z } from "@hono/zod-openapi";
import type { Pool, PoolClient } from "pg";
import {
	type Arm,
	comparisonGroups,
	type Observation,
	projectComparison,
} from "../lib/external-comparison.js";
import { projectHistory } from "../lib/external-history.js";
import type { TrustedTenantContext } from "../middleware/auth.js";
import {
	type CompareExternalRequest,
	type ExternalComparison,
	type ExternalComparisonOverview,
	externalComparison,
	externalOverview,
	type GroupQuery,
} from "../schemas/external-comparison.js";
import {
	type Attempt,
	type Cell,
	type CreateExternal,
	type Page,
	type Seal,
	externalManifest,
	externalRun,
	externalRuns,
	externalTrials,
	validScores,
	type externalBatchReceipt,
	type externalReceipt,
} from "../schemas/external-evaluation-runs.js";
import {
	type ExternalHistory,
	type HistoryQuery,
	externalHistory,
} from "../schemas/external-history.js";
import type {
	ExternalRevisionStatus,
	RevisionStatusQuery,
} from "../schemas/external-revision-status.js";
import { ch } from "./clickhouse.js";
import { loadHistoryCells, sealWindow } from "./external-history.js";
import { readRevisionStatus } from "./external-revision-status.js";
import {
	lockActiveAuthorizedProject,
	projectAuthorization,
	withLockPhaseTransaction,
} from "./project-authorization.js";

export type ExternalOperation =
	| { kind: "list" }
	| { kind: "compare"; input: CompareExternalRequest }
	| { kind: "history"; input: HistoryQuery }
	| { kind: "revision-status"; input: RevisionStatusQuery }
	| { kind: "detail" | "trials"; id: string }
	| { kind: "create"; key: string; input: CreateExternal }
	| { kind: "append"; key: string; id: string; attempts: Attempt[] }
	| { kind: "seal"; key: string; id: string; mode: Seal["mode"] };
export class EvidenceError extends Error {
	constructor(readonly status: 400 | 404 | 409 | 413) {
		super("External evaluation request rejected");
	}
}
type Scope = [organization: string, project: string];
type Run = z.infer<typeof externalRun>;

// Select only the bounded page before looking up coverage. No mutable counters
// or seal-time rewrite: a cell contributes exactly its highest explicit index.
const projection = `r.id,r.project_id,r.reported_by_actor_id,r.source,r.created_at,r.predecessor_id,
 s.sealed_at,s.sealed_by_actor_id,coalesce('sealed_'||s.mode,'uploading') AS state,
 jsonb_build_object('planned',r.planned,'observed',c.observed,'missing',r.planned-c.observed,
 'eligible',c.measured,'excluded',c.excluded,'failed',c.failed,'unavailable',c.unavailable) AS coverage`;
const coverageJoin = `LEFT JOIN external_evaluation_seals s ON (s.organization_id,s.project_id,s.run_id)=(r.organization_id,r.project_id,r.id)
 CROSS JOIN LATERAL (
 SELECT count(*) AS observed,count(*) FILTER(WHERE outcome='measured') AS measured,
 count(*) FILTER(WHERE outcome='excluded') AS excluded,count(*) FILTER(WHERE outcome='failed') AS failed,
 count(*) FILTER(WHERE outcome='unavailable') AS unavailable FROM (
 SELECT DISTINCT ON (position) outcome FROM external_evaluation_attempts
 WHERE organization_id=r.organization_id AND project_id=r.project_id AND run_id=r.id
 ORDER BY position,attempt_index DESC) latest) c`;
function timestamps(row: { created_at: Date; sealed_at: Date | null }) {
	return {
		...row,
		created_at: row.created_at.toISOString(),
		sealed_at: row.sealed_at?.toISOString() ?? null,
	};
}
async function detail(db: PoolClient, scope: Scope, id: string): Promise<Run> {
	const { rows } = await db.query(
		`SELECT ${projection},r.manifest FROM external_evaluation_runs r ${coverageJoin}
 WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3`,
		[...scope, id],
	);
	if (!rows[0]) throw new EvidenceError(404);
	return externalRun.parse(timestamps(rows[0]));
}

const uuid = z.string().uuid();
const runOrder = z.tuple([
	z.literal("newest.v1"),
	uuid,
	uuid,
	z.iso.datetime({ precision: 3 }).refine((date) => !date.startsWith("0000")),
	uuid,
]);
const cellOrder = z.tuple([
	z.literal("plan.v1"),
	uuid,
	uuid,
	uuid,
	z.number().int().min(1).max(10000),
]);
const historyOrder = z.tuple([
	z.literal("history.v1"),
	uuid,
	uuid,
	z.iso.datetime({ precision: 3 }).refine((date) => !date.startsWith("0000")),
	uuid.toLowerCase(),
	z.string().regex(/^[A-Za-z0-9_-]{43}$/),
]);
function encode(values: unknown[]) {
	return Buffer.from(JSON.stringify(values)).toString("base64url");
}
function decode<
	T extends typeof runOrder | typeof cellOrder | typeof historyOrder,
>(scope: Scope, cursor: string | undefined, schema: T): z.infer<T> | undefined {
	if (!cursor) return;
	try {
		const parts = schema.parse(
			JSON.parse(Buffer.from(cursor, "base64url").toString()),
		);
		if (
			parts[1] !== scope[0] ||
			parts[2] !== scope[1] ||
			encode(parts) !== cursor
		)
			throw new EvidenceError(400);
		return parts as z.infer<T>;
	} catch {
		throw new EvidenceError(400);
	}
}
async function list(db: PoolClient, scope: Scope, page: Page) {
	const after = decode(scope, page.cursor, runOrder);
	const limit = Number(page.limit ?? 20);
	const { rows } = await db.query(
		`SELECT ${projection}, r.manifest - 'items' - 'definitions' - 'comparison' AS manifest FROM (
 SELECT * FROM external_evaluation_runs WHERE organization_id=$1 AND project_id=$2
 AND ($3::timestamptz IS NULL OR (created_at,id)<($3::timestamptz,$4::uuid))
 ORDER BY created_at DESC,id DESC LIMIT $5) r ${coverageJoin} ORDER BY r.created_at DESC,r.id DESC`,
		[...scope, after?.[3], after?.[4], limit + 1],
	);
	const last = rows[limit - 1];
	return externalRuns.parse({
		items: rows.slice(0, limit).map(timestamps),
		next_cursor:
			rows.length > limit
				? encode([
						"newest.v1",
						...scope,
						last.created_at.toISOString(),
						last.id,
					])
				: null,
	});
}

async function create(
	db: PoolClient,
	scope: Scope,
	actor: string,
	key: string,
	input: CreateExternal,
) {
	const { manifest, cells, predecessor_id } = input;
	const prior = await db.query(
		`SELECT r.id, r.manifest=$5::jsonb AND r.predecessor_id IS NOT DISTINCT FROM $6::uuid AND
 (SELECT jsonb_agg(jsonb_build_object('arm',arm,'item_key',item_key,'trial_index',trial_index) ORDER BY position)
 FROM external_evaluation_cells WHERE organization_id=$1 AND project_id=$2 AND run_id=r.id)=$7::jsonb AS matches
 FROM external_evaluation_runs r WHERE organization_id=$1 AND project_id=$2 AND reported_by_actor_id=$3 AND retry_key=$4`,
		[...scope, actor, key, manifest, predecessor_id, JSON.stringify(cells)],
	);
	if (prior.rows[0]) {
		if (!prior.rows[0].matches) throw new EvidenceError(409);
		return { run: await detail(db, scope, prior.rows[0].id), replayed: true };
	}
	if (
		predecessor_id &&
		(await detail(db, scope, predecessor_id)).state === "uploading"
	)
		throw new EvidenceError(409);
	const inserted = await db.query(
		`INSERT INTO external_evaluation_runs(organization_id,project_id,reported_by_actor_id,retry_key,manifest,predecessor_id,planned)
 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
		[...scope, actor, key, manifest, predecessor_id, cells.length],
	);
	const id = inserted.rows[0].id;
	await db.query(
		`INSERT INTO external_evaluation_cells(organization_id,project_id,run_id,position,arm,item_key,trial_index)
 SELECT $1,$2,$3,n,c->>'arm',c->>'item_key',(c->>'trial_index')::int FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY AS plan(c,n)`,
		[...scope, id, JSON.stringify(cells)],
	);
	return { run: await detail(db, scope, id), replayed: false };
}

async function append(
	db: PoolClient,
	scope: Scope,
	actor: string,
	key: string,
	run: Run,
	attempts: Attempt[],
) {
	// Reconstruct the original ordered intent from immutable typed columns. This
	// comparison uses private references, not their current ClickHouse visibility.
	const prior = await db.query(
		`SELECT b.id,b.run_id,array_agg(a.id ORDER BY a.batch_position) AS ids,
 jsonb_agg(jsonb_strip_nulls(jsonb_build_object('arm',c.arm,'item_key',c.item_key,'trial_index',c.trial_index,
 'attempt_index',a.attempt_index,'outcome',a.outcome,'scores',a.scores,'trace',CASE WHEN a.trace_id IS NOT NULL THEN
 jsonb_build_object('trace_id',a.trace_id,'observation_id',a.observation_id) END)) ORDER BY a.batch_position)=$5::jsonb AS matches
 FROM external_evaluation_batches b JOIN external_evaluation_attempts a ON (a.organization_id,a.project_id,a.run_id,a.batch_id)=(b.organization_id,b.project_id,b.run_id,b.id)
 JOIN external_evaluation_cells c ON (c.organization_id,c.project_id,c.run_id,c.position)=(a.organization_id,a.project_id,a.run_id,a.position)
 WHERE b.organization_id=$1 AND b.project_id=$2 AND b.reported_by_actor_id=$3 AND b.retry_key=$4 GROUP BY b.id`,
		[...scope, actor, key, JSON.stringify(attempts)],
	);
	const receipt = prior.rows[0];
	if (receipt) {
		if (receipt.run_id !== run.id || !receipt.matches)
			throw new EvidenceError(409);
		return {
			run,
			batch_id: receipt.id,
			attempt_ids: receipt.ids,
			replayed: true,
		};
	}
	if (run.state !== "uploading") throw new EvidenceError(409);
	if (!attempts.every((a) => validScores(run.manifest, a)))
		throw new EvidenceError(400);
	const batch = await db.query(
		`INSERT INTO external_evaluation_batches(organization_id,project_id,run_id,reported_by_actor_id,retry_key)
 VALUES ($1,$2,$3,$4,$5) RETURNING id`,
		[...scope, run.id, actor, key],
	);
	const batch_id = batch.rows[0].id;
	const result = await db.query<{ id: string }>(
		`WITH inserted AS (
 INSERT INTO external_evaluation_attempts(organization_id,project_id,run_id,position,batch_id,batch_position,attempt_index,outcome,scores,trace_id,observation_id)
 SELECT $1,$2,$3,c.position,$4,n,(a->>'attempt_index')::int,a->>'outcome',a->'scores',a#>>'{trace,trace_id}',a#>>'{trace,observation_id}'
 FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS input(a,n)
 JOIN external_evaluation_cells c ON c.organization_id=$1 AND c.project_id=$2 AND c.run_id=$3
 AND c.arm=a->>'arm' AND c.item_key=a->>'item_key' AND c.trial_index=(a->>'trial_index')::int
 RETURNING id,batch_position) SELECT id FROM inserted ORDER BY batch_position`,
		[...scope, run.id, batch_id, JSON.stringify(attempts)],
	);
	if (result.rowCount !== attempts.length) throw new EvidenceError(400);
	return {
		run: await detail(db, scope, run.id),
		batch_id,
		attempt_ids: result.rows.map((row) => row.id),
		replayed: false,
	};
}

async function seal(
	db: PoolClient,
	scope: Scope,
	actor: string,
	key: string,
	run: Run,
	mode: Seal["mode"],
) {
	const prior = await db.query(
		`SELECT run_id,mode FROM external_evaluation_seals WHERE organization_id=$1 AND project_id=$2 AND sealed_by_actor_id=$3 AND retry_key=$4`,
		[...scope, actor, key],
	);
	if (prior.rows[0]) {
		if (prior.rows[0].run_id !== run.id || prior.rows[0].mode !== mode)
			throw new EvidenceError(409);
		return { run, replayed: true };
	}
	if (
		run.state !== "uploading" ||
		(mode === "complete") !== (run.coverage.missing === 0)
	)
		throw new EvidenceError(409);
	await db.query(
		`INSERT INTO external_evaluation_seals(organization_id,project_id,run_id,sealed_by_actor_id,retry_key,mode) VALUES ($1,$2,$3,$4,$5,$6)`,
		[...scope, run.id, actor, key, mode],
	);
	return { run: await detail(db, scope, run.id), replayed: false };
}

type AttemptRow = Pick<Attempt, "attempt_index" | "outcome" | "scores"> & {
	position: number;
	id: string;
	received_at: Date;
	batch_id: string;
	reported_by_actor_id: string;
	trace_id: string | null;
	observation_id: string | null;
};
async function liveReferences(
	[organization_id, project_id]: Scope,
	rows: AttemptRow[],
) {
	const ids = rows.flatMap((a) => (a.trace_id ? [a.trace_id] : []));
	const pairs = rows.flatMap((a) =>
		a.observation_id ? [`${a.trace_id}:${a.observation_id}`] : [],
	);
	if (!ids.length) return new Set<string>();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 1500);
	try {
		const result = await ch().query({
			query: `SELECT DISTINCT trace_id AS ref FROM traces WHERE organization_id={organization_id:String} AND project_id={project_id:String} AND trace_id IN {ids:Array(String)}
 UNION ALL SELECT DISTINCT concat(trace_id,':',observation_id) AS ref FROM observations WHERE organization_id={organization_id:String} AND project_id={project_id:String}
 AND trace_id IN {ids:Array(String)} AND concat(trace_id,':',observation_id) IN {pairs:Array(String)}`,
			query_params: { organization_id, project_id, ids, pairs },
			format: "JSONEachRow",
			abort_signal: controller.signal,
			clickhouse_settings: {
				max_execution_time: 1,
				max_rows_to_read: "1000000",
				max_result_rows: "320",
				max_result_bytes: "65536",
			},
		});
		return new Set(
			(await result.json<{ ref: string }>()).map((row) => row.ref),
		);
	} catch {
		return new Set<string>();
	} finally {
		clearTimeout(timer);
	}
}
async function trials(db: PoolClient, scope: Scope, page: Page, run: Run) {
	const after = decode(scope, page.cursor, cellOrder);
	if (after && after[3] !== run.id) throw new EvidenceError(400);
	const limit = Number(page.limit ?? 20);
	const { rows } = await db.query<Cell & { position: number }>(
		`SELECT position,arm,item_key,trial_index FROM external_evaluation_cells
 WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 AND position>$4 ORDER BY position LIMIT $5`,
		[...scope, run.id, after?.[4] ?? 0, limit + 1],
	);
	const cells = rows.slice(0, limit);
	return externalTrials.parse({
		run_id: run.id,
		project_id: run.project_id,
		state: run.state,
		coverage: run.coverage,
		items: await hydrateTrials(db, scope, run.id, run.manifest, cells),
		next_cursor:
			rows.length > limit
				? encode(["plan.v1", ...scope, run.id, cells.at(-1)!.position])
				: null,
	});
}

async function hydrateTrials(
	db: PoolClient,
	scope: Scope,
	runId: string,
	manifest: Run["manifest"],
	cells: (Cell & { position: number })[],
) {
	const result = await db.query<AttemptRow>(
		`SELECT a.position,a.id,a.batch_id,a.attempt_index,a.outcome,a.scores,a.trace_id,a.observation_id,b.reported_by_actor_id,b.received_at
 FROM external_evaluation_attempts a JOIN external_evaluation_batches b ON (b.organization_id,b.project_id,b.run_id,b.id)=(a.organization_id,a.project_id,a.run_id,a.batch_id)
 WHERE a.organization_id=$1 AND a.project_id=$2 AND a.run_id=$3 AND a.position=ANY($4::int[]) ORDER BY a.position,a.attempt_index DESC`,
		[...scope, runId, cells.map((c) => c.position)],
	);
	const visible = await liveReferences(scope, result.rows);
	const categories = new Map(
		manifest.items.map((i) => [i.item_key, i.category]),
	);
	return cells.map(({ position, ...cell }) => {
		const attempts = result.rows
			.filter((a) => a.position === position)
			.map(({ position: _, trace_id, observation_id, received_at, ...a }) => {
				const trace =
					trace_id &&
					visible.has(trace_id) &&
					(!observation_id || visible.has(`${trace_id}:${observation_id}`))
						? { trace_id, ...(observation_id ? { observation_id } : {}) }
						: null;
				return { ...cell, ...a, received_at: received_at.toISOString(), trace };
			});
		return {
			...cell,
			category: categories.get(cell.item_key)!,
			latest_attempt_index: attempts[0]?.attempt_index ?? null,
			attempts,
		};
	});
}

const maxComparisonBytes = 256 * 1024;
function comparisonPage(
	scope: Scope,
	input: GroupQuery,
	arms: Arm[],
	result: ExternalComparison,
) {
	const { positions, row } = comparisonGroups(
		arms,
		result.candidates.map((c) => c.comparison),
		input,
	);
	const { cursor, ...filters } = input;
	const binding = JSON.stringify([
		scope,
		filters,
		arms.map((a) => a.sealed_at),
	]);
	const continuation = (position: string) =>
		encode([
			position,
			createHash("sha256").update(binding).update(position).digest("base64url"),
		]);
	let start = 0;
	if (cursor) {
		try {
			const [position] = JSON.parse(
				Buffer.from(cursor, "base64url").toString(),
			);
			start = positions.indexOf(position) + 1;
			if (
				!start ||
				start === positions.length ||
				continuation(position) !== cursor
			)
				throw new EvidenceError(400);
		} catch {
			throw new EvidenceError(400);
		}
	}
	let bytes = Buffer.byteLength(JSON.stringify(result)) + 320;
	for (const position of positions.slice(start, start + (input.limit ?? 20))) {
		const next = row(position);
		bytes += Buffer.byteLength(JSON.stringify(next)) + 1;
		if (bytes > maxComparisonBytes) {
			if (!result.rows.length) throw new EvidenceError(413);
			break;
		}
		result.rows.push(next);
	}
	const end = start + result.rows.length;
	if (end < positions.length)
		result.next_cursor = continuation(positions[end - 1]!);
}

async function selectedRuns(db: PoolClient, scope: Scope, ids: string[]) {
	type SelectedRun = Pick<
		Run,
		"id" | "reported_by_actor_id" | "predecessor_id" | "sealed_by_actor_id"
	> & {
		manifest: unknown;
		created_at: Date;
		sealed_at: Date | null;
		state: Arm["state"] | null;
	};
	const { rows } = await db.query<SelectedRun>(
		`SELECT r.id,r.manifest,r.reported_by_actor_id,r.created_at,r.predecessor_id,
 s.sealed_at,s.sealed_by_actor_id,'sealed_'||s.mode AS state
 FROM external_evaluation_runs r LEFT JOIN external_evaluation_seals s
 ON (s.organization_id,s.project_id,s.run_id)=(r.organization_id,r.project_id,r.id)
 WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=ANY($3::uuid[])`,
		[...scope, ids],
	);
	return new Map(
		rows.map((row) => [
			row.id,
			{ ...row, manifest: externalManifest.parse(row.manifest) },
		]),
	);
}

function selectedArms(
	runs: Awaited<ReturnType<typeof selectedRuns>>,
	selectors: CompareExternalRequest["baseline"][],
) {
	const selected = selectors.map((selector) => {
		const run = runs.get(selector.run_id);
		const build = run?.manifest.arms.find((a) => a.arm === selector.arm)?.build;
		if (!run || !build) throw new EvidenceError(404);
		return { selector, build, run };
	});
	// Check the entire scope before disclosing upload state. Seals and their inputs are immutable.
	return selected.map(({ selector, build, run }): Arm => {
		if (!run.state || !run.sealed_at || !run.sealed_by_actor_id)
			throw new EvidenceError(409);
		return {
			...selector,
			build,
			manifest: run.manifest,
			state: run.state,
			created_at: run.created_at.toISOString(),
			sealed_at: run.sealed_at.toISOString(),
			reported_by_actor_id: run.reported_by_actor_id,
			sealed_by_actor_id: run.sealed_by_actor_id,
			predecessor_id: run.predecessor_id,
			cells: [],
		};
	});
}

const latestArmCells = `FROM external_evaluation_cells c LEFT JOIN LATERAL (
 SELECT attempt_index,outcome,scores FROM external_evaluation_attempts
 WHERE organization_id=c.organization_id AND project_id=c.project_id AND run_id=c.run_id AND position=c.position
 ORDER BY attempt_index DESC LIMIT 1) a ON true
 WHERE c.organization_id=$1 AND c.project_id=$2 AND c.run_id=$3 AND c.arm=$4
 ORDER BY c.item_key COLLATE "C",c.trial_index`;

function armCategories(arm: Arm) {
	return new Map(arm.manifest.items.map((i) => [i.item_key, i.category]));
}

async function latestCells(
	db: PoolClient,
	scope: Scope,
	arm: Arm,
	metric: string,
) {
	const categories = armCategories(arm);
	const cells = await db.query<Omit<Observation, "category">>(
		`SELECT c.item_key,c.trial_index,a.attempt_index,a.outcome,
 (SELECT score->'value' FROM jsonb_array_elements(a.scores) score WHERE score->>'name'=$5) AS value
 ${latestArmCells}`,
		[...scope, arm.run_id, arm.arm, metric],
	);
	return cells.rows.map((cell) => ({
		...cell,
		category: categories.get(cell.item_key)!,
	}));
}

async function latestArmScores(db: PoolClient, scope: Scope, arm: Arm) {
	const categories = armCategories(arm);
	const { rows } = await db.query<
		Omit<Observation, "category" | "value"> & {
			scores: Attempt["scores"] | null;
		}
	>(
		`SELECT c.item_key,c.trial_index,a.attempt_index,a.outcome,a.scores
 ${latestArmCells}`,
		[...scope, arm.run_id, arm.arm],
	);
	const cells = rows.map(({ scores, ...cell }) => ({
		...cell,
		category: categories.get(cell.item_key)!,
		values: scores?.length
			? new Map(scores.map(({ name, value }) => [name, value]))
			: null,
	}));
	return (metric: string): Arm => ({
		...arm,
		cells: cells.map(({ values, ...cell }) => ({
			...cell,
			value: values?.get(metric) ?? null,
		})),
	});
}

async function overview(
	db: PoolClient,
	scope: Scope,
	base: Arm,
	candidate: Arm,
) {
	const baselineMetric = await latestArmScores(db, scope, base);
	const candidateMetric = await latestArmScores(db, scope, candidate);
	const candidateDefinitions = new Map(
		candidate.manifest.definitions.map((d) => [d.name, d]),
	);
	const identity = ({ run_id, arm, build, state }: Arm) => ({
		run_id,
		arm,
		build,
		state,
	});
	return {
		baseline: identity(base),
		candidate: identity(candidate),
		metrics: base.manifest.definitions.map((definition) => {
			const metric = definition.name;
			const other = candidateDefinitions.get(metric);
			const projected = projectComparison(
				baselineMetric(metric),
				[candidateMetric(metric)],
				metric,
			);
			return {
				metric,
				baseline: projected.baseline.summary,
				candidate: projected.candidates[0]!.summary,
				baseline_unit:
					definition.type === "numeric" ? (definition.unit ?? null) : null,
				candidate_unit: other?.type === "numeric" ? (other.unit ?? null) : null,
				comparison: projected.candidates[0]!.comparison,
			};
		}),
	};
}

function checkComparisonSize(
	result: ExternalComparison | ExternalComparisonOverview,
) {
	if (Buffer.byteLength(JSON.stringify(result)) > maxComparisonBytes)
		throw new EvidenceError(413);
}

async function compare(
	db: PoolClient,
	scope: Scope,
	input: CompareExternalRequest,
) {
	const selectors = [input.baseline, ...input.candidates];
	const runs = await selectedRuns(
		db,
		scope,
		selectors.map((s) => s.run_id),
	);
	const arms = selectedArms(runs, selectors);
	const context = {
		project_id: scope[1],
		source: "client_reported" as const,
		version: input.version,
	};
	if (input.view === "overview") {
		const result = {
			...context,
			view: input.view,
			...(await overview(db, scope, arms[0]!, arms[1]!)),
		};
		checkComparisonSize(result);
		return externalOverview.parse(result);
	}
	if (!arms[0]!.manifest.definitions.some((d) => d.name === input.metric))
		throw new EvidenceError(400);
	for (const arm of arms)
		arm.cells = await latestCells(db, scope, arm, input.metric);
	const result: ExternalComparison = {
		...context,
		view: input.view,
		metric: input.metric,
		...projectComparison(arms[0]!, arms.slice(1), input.metric),
		rows: [],
		next_cursor: null,
		evidence: null,
	};
	if (input.view === "evidence") {
		const { run_id, arm, item_key, trial_index, attempt_index } = input.target;
		const selectedArm = arms.find((a) => a.run_id === run_id && a.arm === arm);
		if (!selectedArm) throw new EvidenceError(404);
		const { rows } = await db.query<Cell & { position: number }>(
			`SELECT position,arm,item_key,trial_index FROM external_evaluation_cells
 WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 AND arm=$4 AND item_key=$5 AND trial_index=$6`,
			[...scope, run_id, arm, item_key, trial_index],
		);
		if (!rows.length) throw new EvidenceError(404);
		const [trial] = await hydrateTrials(
			db,
			scope,
			run_id,
			selectedArm.manifest,
			rows,
		);
		if (
			!trial ||
			(attempt_index !== undefined &&
				!trial.attempts.some((a) => a.attempt_index === attempt_index))
		)
			throw new EvidenceError(404);
		result.evidence = { run_id, trial };
	} else if (input.view !== "summary")
		comparisonPage(scope, input, arms, result);
	checkComparisonSize(result);
	return externalComparison.parse(result);
}

async function history(
	db: PoolClient,
	scope: Scope,
	actor: string,
	input: HistoryQuery,
) {
	const { baseline, candidate_arm, build, metric, limit = 4 } = input;
	const after = decode(scope, input.cursor, historyOrder);
	const { consumed, continuation } = await sealWindow(
		db,
		scope,
		limit,
		after && { sealed_at: after[3], run_id: after[4] },
	);
	// A continuation is issued only when an older immutable seal exists.
	if (after && !consumed.length) throw new EvidenceError(400);
	const runs = await selectedRuns(db, scope, [
		baseline.run_id,
		...consumed.map((s) => s.run_id),
	]);
	const base = selectedArms(runs, [baseline])[0]!;
	const declaration = base.manifest.comparison;
	const policy = declaration?.metrics.find((m) => m.name === metric);
	const definition = base.manifest.definitions.find((d) => d.name === metric);
	if (!declaration || !policy || !definition) throw new EvidenceError(400);
	const selector = {
		suite: declaration.suite,
		scenario: declaration.scenario,
		candidate_arm,
		build: build ?? null,
		limit,
	};
	function cursor(time: string, id: string) {
		const position = [input.version, ...scope, time, id];
		const binding = [
			position,
			actor,
			baseline.run_id,
			baseline.arm,
			base.sealed_at,
			metric,
			selector,
		];
		return encode([
			...position,
			createHash("sha256").update(JSON.stringify(binding)).digest("base64url"),
		]);
	}
	if (after && cursor(after[3], after[4]) !== input.cursor)
		throw new EvidenceError(400);
	const matches = consumed.filter(({ run_id }) => {
		if (run_id === baseline.run_id && candidate_arm === baseline.arm)
			return false;
		const manifest = runs.get(run_id)?.manifest;
		return (
			manifest?.comparison?.suite === selector.suite &&
			manifest.comparison.scenario === selector.scenario &&
			manifest.arms.some(
				(a) =>
					a.arm === candidate_arm && (build === undefined || a.build === build),
			)
		);
	});
	const candidates = selectedArms(
		runs,
		matches.map(({ run_id }) => ({ run_id, arm: candidate_arm })),
	);
	await loadHistoryCells(db, scope, [base, ...candidates], metric);
	if (!base.cells.length) throw new EvidenceError(400);
	return externalHistory.parse({
		version: input.version,
		project_id: scope[1],
		source: "client_reported",
		selector,
		metric: {
			...policy,
			type: definition.type,
			unit: definition.type === "numeric" ? definition.unit : null,
		},
		...projectHistory(base, candidates, metric),
		scanned_seals: consumed.length,
		next_cursor: continuation
			? cursor(continuation.sealed_at.toISOString(), continuation.run_id)
			: null,
	});
}

type EvidenceResult =
	| ExternalComparison
	| ExternalComparisonOverview
	| ExternalHistory
	| ExternalRevisionStatus
	| Run
	| z.infer<typeof externalRuns>
	| z.infer<typeof externalTrials>
	| z.infer<typeof externalReceipt>
	| z.infer<typeof externalBatchReceipt>;

export async function externalEvidence(
	pool: Pool,
	tenant: TrustedTenantContext,
	page: Page,
	op: ExternalOperation,
): Promise<EvidenceResult> {
	if (tenant.ingestCredential) throw new EvidenceError(404);
	const write = "key" in op;
	const auth = projectAuthorization(
		tenant,
		write ? "curation_write" : "product_read",
	);
	const scope: Scope = [auth.organization_id, page.project_id];
	return withLockPhaseTransaction(
		pool,
		async (db) => {
			if (!(await lockActiveAuthorizedProject(db, page.project_id, auth)))
				throw new EvidenceError(404);
			if (write && "id" in op) {
				const locked = await db.query(
					"SELECT id FROM external_evaluation_runs WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE",
					[...scope, op.id],
				);
				if (!locked.rowCount) throw new EvidenceError(404);
			}
		},
		async (db) => {
			if (op.kind === "list") return list(db, scope, page);
			if (op.kind === "compare") return compare(db, scope, op.input);
			if (op.kind === "history")
				return history(db, scope, auth.actor_id, op.input);
			if (op.kind === "revision-status")
				return readRevisionStatus(db, scope, op.input);
			if (op.kind === "create")
				return create(db, scope, auth.actor_id, op.key, op.input);
			const run = await detail(db, scope, op.id);
			switch (op.kind) {
				case "detail":
					return run;
				case "trials":
					return trials(db, scope, page, run);
				case "append":
					return append(db, scope, auth.actor_id, op.key, run, op.attempts);
				case "seal":
					return seal(db, scope, auth.actor_id, op.key, run, op.mode);
			}
		},
	);
}
