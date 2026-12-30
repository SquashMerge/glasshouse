import {
	observationEvidenceColumns,
	usageEvidenceColumns,
} from "./observation-evidence-read.js";

// Keep selection inside the scoped subquery: filtering a physical copy first
// can resurrect a losing observation or clip a trace's true bounds.
const scope =
	"organization_id = {organization_id: String} AND project_id = {project_id: String}";

const identityFields = [
	"name",
	"user_id",
	"session_id",
	"agent_id",
	"agent_version",
	"env",
	"tags",
	"input_text",
	"output_text",
	"input_retained_truncated",
	"output_retained_truncated",
	"scores_summary",
];
const observationFields = [
	"start_time",
	"type",
	"end_time",
	"duration_ms",
	"precise_duration_ms",
	"start_time_unix_nano",
	"end_time_unix_nano",
	"duration_nano",
	"parent_observation_id",
	"name",
	"status",
	"model",
	"input_text",
	"output_text",
	"input_retained_truncated",
	"output_retained_truncated",
	"metadata",
	"discovery",
];

// One tuple preserves nullable fields from the same winner. Empty ranks are
// legacy: fall back to earliest start then stored fields, not part/merge order.
function comparison(fields: string[], evidence: readonly string[]) {
	const row = `tuple(${fields.join(", ")})`;
	const tie = evidence.length ? `, tuple(${evidence.join(", ")})` : "";
	return `tuple(empty(span_rank), span_rank, start_time, ${row}${tie})`;
}
function winner(output: string[], key = comparison(output, [])) {
	return `argMin(tuple(${output.join(", ")}), ${key}) AS chosen`;
}
function unpack(fields: string[]) {
	return fields.map((field, i) => `chosen.${i + 1} AS ${field}`).join(", ");
}

export function logicalTraces(condition = "") {
	return `(SELECT organization_id, project_id, trace_id, ${unpack(identityFields)},
		first_ms AS start_time, last_ms AS end_time, trace_status AS status,
		first_bound.2 AS start_time_unix_nano, last_bound.2 AS end_time_unix_nano,
		multiIf(isNull(end_time_unix_nano) OR isNull(start_time_unix_nano), NULL,
			end_time_unix_nano < start_time_unix_nano, toUInt64(0), end_time_unix_nano - start_time_unix_nano) AS duration_nano,
		if(duration_nano IS NOT NULL, duration_nano / 1000000,
			if(last_ms IS NULL OR same_bounds, legacy_duration, greatest(0, dateDiff('millisecond', first_ms, last_ms)))) AS precise_duration_ms,
		legacy_duration AS duration_ms
	FROM (
		SELECT organization_id, project_id, trace_id, ${winner(identityFields)},
			min(start_time) AS first_ms, max(end_time) AS last_ms,
			min(start_time) = max(start_time) AND min(end_time) = max(end_time) AS same_bounds,
			min(tuple(start_time, start_time_unix_nano)) AS first_bound,
			maxIf(tuple(end_time, end_time_unix_nano), isNotNull(end_time)) AS last_bound,
			max(coalesce(precise_duration_ms, duration_ms)) AS legacy_duration,
			if(countIf(status = 'error') > 0, 'error', 'ok') AS trace_status
		FROM traces WHERE ${scope} ${condition}
		GROUP BY organization_id, project_id, trace_id
	)) AS traces`;
}

export function logicalObservations(
	condition = "",
	projection:
		| "list"
		| "detail"
		| "rest-detail"
		| "trace-usage"
		| "session-usage" = "list",
) {
	const fields =
		projection === "list" ? observationFields : [...observationFields, "otlp"];
	const session = projection === "session-usage";
	const usage = session || projection === "trace-usage";
	const evidence =
		usage || projection === "rest-detail" ? observationEvidenceColumns : [];
	const attribution = [
		"session_attribution_version",
		"session_attribution_state",
	];
	// Narrow only the argMin result, never its REST comparison key.
	const output = usage
		? ["parent_observation_id", ...usageEvidenceColumns]
		: [...fields, ...evidence];
	if (session) output.push("start_time", "discovery", ...attribution);
	const key = comparison(fields, evidence);
	// Veto conflicting attestations only at the winning REST key. Identical
	// retries agree; neither a newer writer nor an enum ordering proves a claim.
	const agreement = session
		? `, uniqExactArgMin(tuple(${attribution.join(", ")}), ${key}) = 1 AS agreed`
		: "";
	return `(SELECT organization_id, project_id, trace_id, observation_id, ${unpack(output)}${session ? ", agreed" : ""}
	FROM (
		SELECT organization_id, project_id, trace_id, observation_id, ${winner(output, key)}${agreement}
		FROM observations WHERE ${scope} ${condition}
		GROUP BY organization_id, project_id, trace_id, observation_id
	)) AS observations`;
}

export function discoveryCandidates(
	tokens: string[],
	params: Record<string, unknown>,
) {
	if (!params.time_from || !params.time_to || !tokens.length)
		throw new Error("Missing discovery bounds");
	const predicate = [
		"start_time >= {time_from: DateTime64(3)}",
		"start_time <= {time_to: DateTime64(3)}",
		...tokens.map((value, i) => {
			params[`label${i}`] = value;
			return `has(discovery, {label${i}: String})`;
		}),
	].join(" AND ");
	return {
		query: `SELECT trace_id FROM observations WHERE ${scope} AND ${predicate}`,
		predicate,
	};
}

// Re-select candidate histories by trace key: a conflicting copy outside
// the window can disqualify a matching span. Check every label again.
export function discoverySource(
	tokens: string[],
	params: Record<string, unknown>,
	traces: boolean,
) {
	const { query, predicate } = discoveryCandidates(tokens, params);
	const candidates = `AND trace_id IN (${query})`;
	const matches = `FROM ${logicalObservations(candidates)} WHERE ${predicate}`;
	return traces
		? logicalTraces(`AND trace_id IN (SELECT trace_id ${matches})`)
		: `(SELECT * ${matches}) AS observations`;
}

export const discoverySettings = {
	max_rows_to_read: "500000",
	max_bytes_to_read: "268435456",
	max_rows_in_set: "10000",
	max_execution_time: 10,
	read_overflow_mode: "throw",
	set_overflow_mode: "throw",
	timeout_overflow_mode: "throw",
	wait_end_of_query: 1,
} as const;
