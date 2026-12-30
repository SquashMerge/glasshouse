import type { PoolClient } from "pg";
import {
	externalRevisionStatus,
	type RevisionStatusQuery,
} from "../schemas/external-revision-status.js";

type Recording = {
	run_id: string;
	created_at: Date;
	sealed_at: Date | null;
	mode: "partial" | "complete" | null;
	arm_planned: boolean;
};

export async function readRevisionStatus(
	db: PoolClient,
	scope: [string, string],
	input: RevisionStatusQuery,
) {
	const { version, ...selector } = input;
	// One ordered seek and two point probes. Bound time holding the active
	// Project fence even on lock contention or an unexpected plan.
	await db.query("SET LOCAL statement_timeout = '250ms'");
	const { rows } = await db.query<Recording>(
		`SELECT k.run_id, k.created_at, s.sealed_at, s.mode, p.planned IS TRUE AS arm_planned
 FROM (
   SELECT organization_id, project_id, run_id, created_at, arm
   FROM external_evaluation_revision_keys
   WHERE organization_id=$1 AND project_id=$2 AND suite=$3 AND scenario=$4 AND arm=$5 AND build=$6
   ORDER BY created_at DESC, run_id DESC LIMIT 1
 ) k
 LEFT JOIN LATERAL (
   SELECT sealed_at, mode FROM external_evaluation_seals
   WHERE organization_id=k.organization_id AND project_id=k.project_id AND run_id=k.run_id LIMIT 1
 ) s ON true
 LEFT JOIN LATERAL (
   SELECT true AS planned FROM external_evaluation_cells c
   WHERE c.organization_id=k.organization_id AND c.project_id=k.project_id AND c.run_id=k.run_id
     AND c.arm=$5 AND c.arm COLLATE "C"=k.arm LIMIT 1
 ) p ON true`,
		[...scope, selector.suite, selector.scenario, selector.arm, selector.build],
	);
	const row = rows[0];
	return externalRevisionStatus.parse({
		version,
		project_id: scope[1],
		source: "client_reported",
		selector,
		status: !row ? "no_match" : row.mode ? `sealed_${row.mode}` : "uploading",
		run: row
			? {
					run_id: row.run_id,
					created_at: row.created_at.toISOString(),
					sealed_at: row.sealed_at?.toISOString() ?? null,
					arm_planned: row.arm_planned,
				}
			: null,
	});
}
