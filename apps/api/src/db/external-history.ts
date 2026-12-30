import type { PoolClient } from "pg";
import type { Arm, Observation } from "../lib/external-comparison.js";

type Scope = [organization: string, project: string];
type Seal = { run_id: string; sealed_at: Date };

export async function sealWindow(
	db: PoolClient,
	scope: Scope,
	limit: number,
	after?: { sealed_at: string; run_id: string },
) {
	// Seek by both keys. The extra seal is only a continuation signal, never
	// part of the manifest lookup or the set of arms eligible for hydration.
	const { rows } = await db.query<Seal>(
		`WITH seals AS MATERIALIZED (
 SELECT run_id, sealed_at FROM external_evaluation_seals
 WHERE organization_id=$1 AND project_id=$2
 AND (sealed_at,run_id)<(coalesce($4::timestamptz,'infinity'),$5::uuid)
 AND ($4 IS NULL OR EXISTS (
   SELECT 1 FROM external_evaluation_seals
   WHERE organization_id=$1 AND project_id=$2 AND sealed_at=$4 AND run_id=$5
 ))
 ORDER BY sealed_at DESC,run_id DESC LIMIT $3
) SELECT * FROM seals ORDER BY sealed_at DESC,run_id DESC`,
		[...scope, limit + 1, after?.sealed_at, after?.run_id],
	);
	return {
		consumed: rows.slice(0, limit),
		continuation: rows.length > limit ? rows[limit - 1] : undefined,
	};
}

export async function loadHistoryCells(
	db: PoolClient,
	scope: Scope,
	arms: Arm[],
	metric: string,
) {
	// Keep both probes correlated: at most one 10k-cell plan per selector,
	// then only its highest-index attempt per position, even for sparse runs.
	const { rows } = await db.query<
		Omit<Observation, "category"> & { slot: number }
	>(
		`SELECT sel.ordinality::int - 1 AS slot,c.item_key,c.trial_index,a.attempt_index,a.outcome,
 (SELECT score->'value' FROM jsonb_array_elements(a.scores) score WHERE score->>'name'=$5) AS value
 FROM unnest($3::uuid[],$4::text[]) WITH ORDINALITY AS sel(run_id,arm,ordinality)
 CROSS JOIN LATERAL (
   SELECT organization_id,project_id,run_id,position,item_key,trial_index FROM external_evaluation_cells
   WHERE organization_id=$1 AND project_id=$2 AND run_id=sel.run_id AND arm=sel.arm
   ORDER BY item_key,trial_index LIMIT 10000
 ) c LEFT JOIN LATERAL (
   SELECT attempt_index,outcome,scores FROM external_evaluation_attempts
   WHERE organization_id=c.organization_id AND project_id=c.project_id AND run_id=c.run_id AND position=c.position
   ORDER BY attempt_index DESC LIMIT 1
 ) a ON true
 ORDER BY sel.ordinality,c.item_key COLLATE "C",c.trial_index`,
		[...scope, arms.map((a) => a.run_id), arms.map((a) => a.arm), metric],
	);
	const categories = arms.map(
		(a) => new Map(a.manifest.items.map((i) => [i.item_key, i.category])),
	);
	for (const { slot, ...cell } of rows)
		arms[slot]!.cells.push({
			...cell,
			category: categories[slot]!.get(cell.item_key)!,
		});
}
