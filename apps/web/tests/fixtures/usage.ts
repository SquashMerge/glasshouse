const absent = {
	eligible: 4,
	contributing: 0,
	ambiguous: 1,
	absent: 3,
	duplicate: 0,
	invalid: 0,
	conflict: 0,
	reported_sum: null,
};

export const origin = {
	schema_version: 1,
	source: "trace_derived",
	scope: "retained_trace",
	read_started_at: "2026-01-01T00:00:00.000Z",
} as const;

export const noReports = {
	...origin,
	status: "available",
	observations: 7,
	excluded: 1,
	unproven: 1,
	unknown: 1,
	eligible: 4,
	ambiguous: 1,
	contributing: 0,
	input_tokens: absent,
	output_tokens: absent,
	cache_read_input_tokens: absent,
	cache_write_input_tokens: absent,
	reasoning_tokens: absent,
	total_tokens: absent,
} as const;

export const reports = {
	...noReports,
	contributing: 2,
	input_tokens: {
		...absent,
		contributing: 2,
		absent: 0,
		conflict: 1,
		reported_sum: "18014398509481981",
	},
	output_tokens: { ...absent, contributing: 1, absent: 2, reported_sum: "0" },
} as const;
