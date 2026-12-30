import type { Pool, PoolClient } from "pg";
import type { TrustedTenantContext } from "../middleware/auth.js";
import { withActiveAuthorizedProjectLock } from "../tenancy.js";
import { EvidenceError } from "./external-evaluation-runs.js";
import {
	type ExpectedExport,
	type ExportEnd,
	type ExportHeader,
	type ExportOptions,
	type ExportPlan,
	type ExportTrial,
	projectExternalExportPage,
} from "../lib/external-export.js";

type RunKey = Pick<ExportHeader, "organization_id" | "project_id" | "run_id">;
const maxManifestBytes = 2 * 1024 * 1024;
const maxScoresBytes = 16 * 1024;
type StoredRun = Pick<
	ExportHeader,
	| keyof RunKey
	| "source"
	| "predecessor_id"
	| "state"
	| "planned"
	| "definition_count"
	| "item_count"
> & {
	created_at: Date;
	sealed_at: Date;
	manifest: string;
	trial_count: number;
	observed_count: number;
	accepted_count: number;
};

function key(row: RunKey) {
	return [row.organization_id, row.project_id, row.run_id];
}

function requireRun(run: RunKey, row: RunKey) {
	if (
		row.organization_id !== run.organization_id ||
		row.project_id !== run.project_id ||
		row.run_id !== run.run_id
	)
		throw new Error("INCOMPLETE_EXPORT");
}

// jsonb::text spells decimals without exponents. Reject values that would
// silently round or underflow in the driver's normal JSON parser. No nulls
// are valid in a manifest or score, so the existing schema fails closed.
function storedJson(text: string) {
	return JSON.parse(text, (_key, value, context?: { source?: string }) => {
		if (typeof value !== "number") return value;
		const raw = context?.source;
		if (!raw || raw.length > 350 || !Number.isFinite(value)) return null;
		const decimal = raw.includes(".") ? raw.replace(/\.?0+$/, "") : raw;
		const [digits, exponent] = String(Math.abs(value)).split("e-");
		const canonical = exponent
			? `${value < 0 ? "-" : ""}0.${"0".repeat(Number(exponent) - 1)}${digits!.replace(".", "")}`
			: String(value);
		return decimal === canonical ? value : null;
	});
}

async function loadRun(db: PoolClient, scope: RunKey) {
	const { rows } = await db.query<StoredRun>(
		`SELECT r.organization_id,r.project_id,r.id AS run_id,r.source,r.predecessor_id,
 r.created_at,s.sealed_at,'sealed_'||s.mode AS state,r.planned,r.manifest::text AS manifest,
 jsonb_array_length(r.manifest->'definitions') AS definition_count,
 jsonb_array_length(r.manifest->'items') AS item_count,
 (SELECT count(*)::int FROM external_evaluation_cells c
  WHERE (c.organization_id,c.project_id,c.run_id)=(r.organization_id,r.project_id,r.id)) AS trial_count,
 counts.observed_count,counts.accepted_count
 FROM external_evaluation_runs r JOIN projects p
 ON (p.organization_id,p.id)=(r.organization_id,r.project_id) AND p.status='active'
 JOIN external_evaluation_seals s
 ON (s.organization_id,s.project_id,s.run_id)=(r.organization_id,r.project_id,r.id)
 CROSS JOIN LATERAL (
   SELECT count(DISTINCT a.position)::int AS observed_count,count(*)::int AS accepted_count
   FROM external_evaluation_attempts a
   WHERE (a.organization_id,a.project_id,a.run_id)=(r.organization_id,r.project_id,r.id)
 ) counts
 WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3
 AND (r.predecessor_id IS NULL OR EXISTS (
   SELECT 1 FROM external_evaluation_seals prior
   WHERE (prior.organization_id,prior.project_id,prior.run_id)=(r.organization_id,r.project_id,r.predecessor_id)))
 AND r.created_at <= s.sealed_at
 AND CASE WHEN pg_column_size(r.manifest) <= $4 THEN octet_length(r.manifest::text) <= $4 ELSE false END
 FOR SHARE OF p`,
		[...key(scope), maxManifestBytes],
	);
	const run = rows[0];
	if (!run || run.item_count > 10000) throw new Error("INCOMPLETE_EXPORT");
	requireRun(scope, run);
	return run;
}

async function loadPlan(db: PoolClient, run: ExportHeader) {
	const { rows } = await db.query<RunKey & Omit<ExportPlan, "category">>(
		`SELECT c.organization_id,c.project_id,c.run_id,c.position,c.arm,c.item_key,c.trial_index,
 a.latest_attempt_index,a.accepted_count,a.latest_attempt_index IS NULL AS missing
 FROM external_evaluation_cells c CROSS JOIN LATERAL (
   SELECT max(attempt_index) AS latest_attempt_index,count(*)::int AS accepted_count
   FROM external_evaluation_attempts
   WHERE (organization_id,project_id,run_id,position)=(c.organization_id,c.project_id,c.run_id,c.position)
 ) a WHERE c.organization_id=$1 AND c.project_id=$2 AND c.run_id=$3 ORDER BY c.position LIMIT 10000`,
		key(run),
	);
	const categories = new Map(
		run.manifest.items.map((i) => [i.item_key, i.category]),
	);
	return rows.map((row) => {
		requireRun(run, row);
		return { ...row, category: categories.get(row.item_key)! };
	});
}

async function loadTrials(
	db: PoolClient,
	run: ExportHeader,
	offset: number,
	limit: number,
) {
	type Row = RunKey & {
		position: number;
		attempt_index: number | null;
		outcome: ExportTrial["attempts"][number]["outcome"] | null;
		scores: string | null;
	};
	// As in comparison's latestCells, select by explicit index, never receipt
	// order or outcome. Limit each cell before transferring any score arrays.
	const { rows } = await db.query<Row>(
		`SELECT c.organization_id,c.project_id,c.run_id,c.position,a.attempt_index,a.outcome,
 CASE WHEN pg_column_size(a.scores) <= $7 THEN
   CASE WHEN octet_length(a.scores::text) <= $7 THEN a.scores::text END END AS scores
 FROM external_evaluation_cells c LEFT JOIN LATERAL (
   SELECT attempt_index,outcome,scores FROM external_evaluation_attempts
   WHERE (organization_id,project_id,run_id,position)=(c.organization_id,c.project_id,c.run_id,c.position)
   ORDER BY attempt_index DESC LIMIT $6
 ) a ON true
 WHERE c.organization_id=$1 AND c.project_id=$2 AND c.run_id=$3 AND c.position>$4 AND c.position<=$5
 ORDER BY c.position,a.attempt_index DESC`,
		[
			...key(run),
			offset,
			offset + limit,
			run.history === "latest" ? 1 : 8,
			maxScoresBytes,
		],
	);
	const trials: ExportTrial[] = [];
	for (const row of rows) {
		requireRun(run, row);
		const { position, attempt_index, outcome, scores } = row;
		if (trials.at(-1)?.position !== position)
			trials.push({ position, attempts: [] });
		if (attempt_index === null) continue;
		if (outcome === null || scores === null)
			throw new Error("INCOMPLETE_EXPORT");
		trials.at(-1)!.attempts.push({
			attempt_index,
			outcome,
			scores: storedJson(scores),
		});
	}
	return trials;
}

// Internal only. The caller owns the transaction and must authorize this
// Project first, audit before commit and withhold the page until commit.
export function readExternalExportPage(
	db: PoolClient,
	expected: ExpectedExport,
	options: ExportOptions,
) {
	return projectExternalExportPage(expected, options, async (binding) => {
		if (db.getTransactionStatus() !== "T") throw new Error("INCOMPLETE_EXPORT");
		const run = await loadRun(db, binding);
		const { definition_count, item_count, trial_count, observed_count } = run;
		const { history } = binding;
		const common = {
			organization_id: run.organization_id,
			project_id: run.project_id,
			run_id: run.run_id,
			history,
			definition_count,
			item_count,
		};
		const header: ExportHeader = {
			...common,
			format: "external-export.v1",
			projection: "comparison.v1",
			source: run.source,
			state: run.state,
			predecessor_id: run.predecessor_id,
			created_at: run.created_at.toISOString(),
			sealed_at: run.sealed_at.toISOString(),
			planned: run.planned,
			manifest: storedJson(run.manifest),
		};
		const end: ExportEnd = {
			...common,
			trial_count,
			observed_count,
			missing_count: trial_count - observed_count,
			attempt_count: history === "latest" ? observed_count : run.accepted_count,
			record_count: 2 + definition_count + item_count + trial_count,
		};
		return {
			header,
			end,
			plan: await loadPlan(db, header),
			readTrials: (offset, limit) => loadTrials(db, header, offset, limit),
		};
	});
}

export async function prepareExternalExportPage(
	pool: Pool,
	tenant: TrustedTenantContext,
	selection: Omit<ExpectedExport, "organization_id">,
	options: ExportOptions,
) {
	if (tenant.ingestCredential) throw new EvidenceError(404);
	const scope = { ...selection, organization_id: tenant.organizationId };
	return withActiveAuthorizedProjectLock(
		pool,
		{ ...tenant, projectId: scope.project_id },
		async (db) => {
			await db.query("SET LOCAL statement_timeout = '5s'");
			const run = await db.query<{ sealed: boolean }>(
				`SELECT s.run_id IS NOT NULL AS sealed FROM external_evaluation_runs r
 LEFT JOIN external_evaluation_seals s
 ON (s.organization_id,s.project_id,s.run_id)=(r.organization_id,r.project_id,r.id)
 WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3`,
				key(scope),
			);
			if (!run.rows[0]) throw new EvidenceError(404);
			if (!run.rows[0].sealed) throw new EvidenceError(409);
			const page = await readExternalExportPage(db, scope, options).catch(
				(cause) => {
					if (cause.message === "RECORD_TOO_LARGE")
						throw new EvidenceError(413);
					if (
						["PHASE_ORDER", "WRONG_REVISION", "INVALID_LIMIT"].includes(
							cause.message,
						)
					)
						throw new EvidenceError(400);
					throw cause;
				},
			);
			const receipt = await db.query(
				`INSERT INTO external_export_page_audit_events (organization_id,project_id,run_id,actor_id)
 VALUES ($1,$2,$3,$4)`,
				[...key(scope), tenant.actorId],
			);
			if (receipt.rowCount !== 1) throw new Error("Missing page audit");
			return page;
		},
		"destructive",
		2000,
	);
}
