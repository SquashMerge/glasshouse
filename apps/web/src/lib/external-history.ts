import {
	ApiError,
	externalRoot,
	getExternalRun,
	listExternalRuns,
	type ExternalRunSummary,
} from "./api";
import { authedFetch } from "./auth";
import {
	sameArm,
	validDefinition,
	validNextCursor,
	type Arm,
	type MetricSummary,
	type Selection,
} from "./external-comparison";

type Policy = {
	name: string;
	version: string;
	role: "quality" | "performance" | "usage" | "cost";
	direction: "higher" | "lower" | "unordered";
	aggregation: "median" | "rate" | "frequencies";
};
export type HistoryDeclaration = {
	version: "paired.v1";
	suite: string;
	scenario: string;
	runner_revision: string;
	scorer_revision: string;
	corpus_revision: string;
	treatment: "arm_build";
	pairing: "item_trial";
	denominator: "supplied_measured_trials";
	metrics: Policy[];
};
export type HistoryMetric = Policy & {
	type: "numeric" | "boolean" | "categorical";
	unit: string | null;
};
export type Revision = {
	suite: string;
	scenario: string;
	arm: string;
	build: string;
};
type Recording = {
	run_id: string;
	created_at: string;
	sealed_at: string | null;
	arm_planned: boolean;
};
type RevisionResult = {
	version: "revision-status.v1";
	project_id: string;
	source: "client_reported";
	selector: Revision;
} & (
	| { status: "no_match"; run: null }
	| { status: ExternalRunSummary["state"]; run: Recording }
);
type Counts = Pick<
	MetricSummary,
	"coverage" | "denominator" | "omitted" | "distinct_items"
>;
type Stats = Omit<MetricSummary, keyof Counts | "frequencies">;
export type HistoryPoint = Arm &
	Counts & {
		state: "sealed_complete" | "sealed_partial";
		sealed_at: string;
		build: string;
		reasons: string[];
	} & (
		| { compatibility: "compatible"; summary: Stats }
		| { compatibility: "incompatible"; summary: null }
	);
export type HistorySelection = {
	baseline: Arm & Pick<HistoryPoint, "build" | "state" | "sealed_at">;
	metric: HistoryMetric;
	suite: string;
	scenario: string;
	candidate_arm: string;
	build: string | null;
};
export type HistoryPage = {
	version: "history.v1";
	project_id: string;
	source: "client_reported";
	selector: Pick<
		HistorySelection,
		"suite" | "scenario" | "candidate_arm" | "build"
	> & { limit: number };
	metric: HistoryMetric;
	baseline: HistoryPoint;
	points: HistoryPoint[];
	scanned_seals: number;
	next_cursor: string | null;
};

function check(condition: unknown): asserts condition {
	if (!condition) throw new Error("Unexpected external evidence");
}
function exact(value: object, fields: string) {
	const names = fields.split(" ");
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length === names.length &&
		names.every((name) => Object.hasOwn(value, name))
	);
}
function matches<T extends object>(value: T, expected: T) {
	return (
		exact(value, Object.keys(expected).join(" ")) &&
		(Object.keys(expected) as (keyof T)[]).every(
			(key) => value[key] === expected[key],
		)
	);
}
export function publicLabel(value: unknown) {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(value) &&
		!/(?:api[_-]?key|password|secret|credential|private[_-]?key|access[_-]?token|refresh[_-]?token|^(?:bearer|authorization|sk-|rk-|pk-|glpat-|hf_|gh[pous]_|gh_ing_|github_pat_|xox[baprs]-|akia|AIza|eyJ)|[a-f0-9]{32})/i.test(
			value,
		)
	);
}
function uuid(value: string) {
	return (
		typeof value === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			value,
		)
	);
}
function stamp(value: string | null) {
	return (
		typeof value === "string" &&
		value.length === 24 &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString() === value
	);
}
function count(n: number) {
	return Number.isInteger(n) && n >= 0 && n <= 10000;
}
function validCoverage(c: Counts["coverage"]) {
	return (
		exact(c, "planned observed eligible excluded missing failed unavailable") &&
		Object.values(c).every(count) &&
		c.planned === c.observed + c.missing &&
		c.observed === c.eligible + c.excluded + c.failed + c.unavailable
	);
}
const pins =
	"version runner scorer host model options corpus revision protocol arms";
function checkRun(run: ExternalRunSummary, detail = false) {
	const m = run.manifest;
	check(
		exact(
			run,
			"id project_id reported_by_actor_id source predecessor_id created_at sealed_at sealed_by_actor_id state coverage manifest",
		) &&
			uuid(run.id) &&
			uuid(run.reported_by_actor_id) &&
			(run.predecessor_id === null || uuid(run.predecessor_id)) &&
			run.source === "client_reported" &&
			stamp(run.created_at) &&
			validCoverage(run.coverage) &&
			run.coverage.planned > 0,
	);
	check(
		run.state === "uploading"
			? !detail && run.sealed_at === null && run.sealed_by_actor_id === null
			: stamp(run.sealed_at) &&
					!!run.sealed_by_actor_id &&
					uuid(run.sealed_by_actor_id) &&
					run.state ===
						(run.coverage.missing ? "sealed_partial" : "sealed_complete"),
	);
	check(
		exact(
			m,
			detail
				? `${pins} items definitions${Object.hasOwn(m, "comparison") ? " comparison" : ""}`
				: pins,
		) &&
			m.version === "external.v1" &&
			[
				m.runner,
				m.scorer,
				m.host,
				m.model,
				m.options,
				m.corpus,
				m.revision,
				m.protocol,
			].every(publicLabel),
	);
	check(
		Array.isArray(m.arms) &&
			m.arms.length > 0 &&
			m.arms.length <= 16 &&
			m.arms.every(
				(a) =>
					exact(a, "arm build") && publicLabel(a.arm) && publicLabel(a.build),
			) &&
			new Set(m.arms.map((a) => a.arm)).size === m.arms.length,
	);
}
export async function historyRuns(
	project: string,
	cursor: string | undefined,
	signal: AbortSignal,
) {
	const page = await listExternalRuns(project, cursor, signal);
	check(
		exact(page, "items next_cursor") &&
			Array.isArray(page.items) &&
			new Set(page.items.map((r) => r.id)).size === page.items.length,
	);
	for (const run of page.items) checkRun(run);
	return page;
}
export async function historyBaseline(
	project: string,
	id: string,
	signal: AbortSignal,
) {
	check(uuid(id));
	const run = await getExternalRun(project, id, signal);
	checkRun(run, true);
	const { definitions, items, comparison: c } = run.manifest;
	check(
		Array.isArray(items) &&
			items.length > 0 &&
			items.length <= 10000 &&
			items.every(
				(i) =>
					exact(i, "item_key category") &&
					publicLabel(i.item_key) &&
					publicLabel(i.category),
			) &&
			new Set(items.map((i) => i.item_key)).size === items.length,
	);
	check(
		Array.isArray(definitions) &&
			definitions.length > 0 &&
			definitions.length <= 16 &&
			new Set(definitions.map((d) => d.name)).size === definitions.length,
	);
	for (const d of definitions) {
		check(
			validDefinition(d) &&
				publicLabel(d.name) &&
				exact(
					d,
					`name type${d.type === "numeric" && d.unit !== undefined ? " unit" : ""}${d.type !== "boolean" && d.allowed_values !== undefined ? " allowed_values" : ""}`,
				),
		);
		if (d.type === "categorical") check(d.allowed_values.every(publicLabel));
		if (d.type === "numeric" && d.unit !== undefined)
			check(publicLabel(d.unit));
	}
	const metrics: HistoryMetric[] = [];
	if (c !== undefined) {
		check(
			exact(
				c,
				"version suite scenario runner_revision scorer_revision corpus_revision treatment pairing denominator metrics",
			) &&
				c.version === "paired.v1" &&
				[
					c.suite,
					c.scenario,
					c.runner_revision,
					c.scorer_revision,
					c.corpus_revision,
				].every(publicLabel) &&
				c.treatment === "arm_build" &&
				c.pairing === "item_trial" &&
				c.denominator === "supplied_measured_trials" &&
				Array.isArray(c.metrics) &&
				c.metrics.length === definitions.length,
		);
		for (const d of definitions) {
			const p = c.metrics.find((m) => m.name === d.name);
			check(
				p &&
					exact(p, "name version role direction aggregation") &&
					publicLabel(p.version) &&
					["quality", "performance", "usage", "cost"].includes(p.role),
			);
			check(
				d.type === "categorical"
					? p.direction === "unordered" && p.aggregation === "frequencies"
					: ["higher", "lower"].includes(p.direction) &&
							(d.type === "boolean"
								? p.aggregation === "rate"
								: p.aggregation === "median" && publicLabel(d.unit)),
			);
			metrics.push({
				...p,
				type: d.type,
				unit: d.type === "numeric" ? d.unit! : null,
			});
		}
	}
	return { run, metrics, declaration: c };
}

async function read<T>(
	project: string,
	path: "history" | "revision-status",
	body: object,
	signal: AbortSignal,
): Promise<T> {
	check(uuid(project));
	const response = await authedFetch(
		`${externalRoot}/${path}?${new URLSearchParams({ project_id: project })}`,
		{
			method: "POST",
			cache: "no-store",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal,
		},
	);
	if (response.status === 503 && path === "revision-status") {
		check(
			matches(await response.json(), {
				status: "indeterminate",
				retryable: true,
			}),
		);
		throw new ApiError(503, "INDETERMINATE", "Recording status indeterminate");
	}
	if (!response.ok)
		throw new ApiError(
			response.status,
			"REQUEST_FAILED",
			"Evidence unavailable",
		);
	check(response.status === 200);
	return response.json();
}
export async function checkRevision(
	project: string,
	selector: Revision,
	signal: AbortSignal,
) {
	check(
		exact(selector, "suite scenario arm build") &&
			Object.values(selector).every(publicLabel),
	);
	const version = "revision-status.v1";
	const data = await read<RevisionResult>(
		project,
		"revision-status",
		{ version, ...selector },
		signal,
	);
	check(
		exact(data, "version project_id source selector status run") &&
			data.project_id === project &&
			data.source === "client_reported" &&
			data.version === version &&
			matches(data.selector, selector),
	);
	const { status, run } = data;
	if (status === "no_match") check(run === null);
	else {
		check(
			exact(run, "run_id created_at sealed_at arm_planned") &&
				uuid(run.run_id) &&
				typeof run.arm_planned === "boolean" &&
				stamp(run.created_at),
		);
		check(
			status === "uploading"
				? run.sealed_at === null
				: (status === "sealed_partial" || status === "sealed_complete") &&
						stamp(run.sealed_at),
		);
	}
	return data;
}

const mismatches = new Set([
	"runner",
	"scorer",
	"host",
	"model",
	"options",
	"corpus",
	"revision",
	"protocol",
	"definitions",
	"category",
	"matrix",
	"empty_arm",
	"runner_revision",
	"scorer_revision",
	"corpus_revision",
	"metric_policy",
	"missing_metric",
]);
function checkPoint(
	point: HistoryPoint,
	base: HistoryPoint,
	metric: HistoryMetric,
) {
	check(
		exact(
			point,
			"run_id arm build state sealed_at coverage denominator omitted distinct_items compatibility reasons summary",
		),
	);
	const {
		coverage: c,
		denominator: n,
		omitted,
		distinct_items,
		reasons,
		summary: s,
		state,
	} = point;
	check(
		uuid(point.run_id) &&
			publicLabel(point.arm) &&
			publicLabel(point.build) &&
			stamp(point.sealed_at) &&
			validCoverage(c),
	);
	check(
		(state === "sealed_partial" ||
			(state === "sealed_complete" && !c.missing)) &&
			[n, omitted, distinct_items].every(count) &&
			n + omitted === c.eligible &&
			distinct_items <= n &&
			!!distinct_items === !!n,
	);
	check(
		Array.isArray(reasons) &&
			reasons.length <= mismatches.size + 1 &&
			new Set(reasons).size === reasons.length &&
			reasons.includes("partial") ===
				(state === "sealed_partial" || base.state === "sealed_partial"),
	);
	const conflicts = reasons.filter((r) => r !== "partial");
	if (point.compatibility === "incompatible") {
		check(
			s === null &&
				conflicts.length > 0 &&
				conflicts.every((r) => mismatches.has(r)) &&
				conflicts.includes("empty_arm") === (c.planned === 0) &&
				(c.planned === base.coverage.planned || conflicts.includes("matrix")) &&
				(!conflicts.includes("missing_metric") || !n),
		);
		return;
	}
	check(
		point.compatibility === "compatible" &&
			!conflicts.length &&
			c.planned > 0 &&
			c.planned === base.coverage.planned &&
			s &&
			exact(s, "true_count rate mean median p25 p75 p90 descriptive_wilson_95"),
	);
	const numeric = [s.mean, s.median, s.p25, s.p75, s.p90];
	if (metric.type === "numeric" && n)
		check(
			numeric.every(
				(v) => typeof v === "number" && Math.abs(v) <= Number.MAX_SAFE_INTEGER,
			) &&
				s.p25! <= s.median! &&
				s.median! <= s.p75! &&
				s.p75! <= s.p90!,
		);
	else check(numeric.every((v) => v === null));
	const interval = s.descriptive_wilson_95;
	if (metric.type === "boolean") {
		check(
			s.true_count !== null &&
				count(s.true_count) &&
				s.true_count <= n &&
				s.rate === (n ? s.true_count / n : null),
		);
		if (
			n &&
			state === "sealed_complete" &&
			distinct_items === n &&
			!omitted &&
			!c.failed &&
			!c.unavailable
		) {
			check(
				interval &&
					exact(interval, "lower upper") &&
					Number.isFinite(interval.lower) &&
					Number.isFinite(interval.upper) &&
					interval.lower >= 0 &&
					interval.lower <= interval.upper &&
					interval.upper <= 1,
			);
		} else check(interval === null);
	} else check(s.true_count === null && s.rate === null && interval === null);
}
export async function readHistory(
	project: string,
	selection: HistorySelection,
	cursor: string | undefined,
	signal: AbortSignal,
	prior: HistoryPage[] = [],
) {
	const { baseline, metric, suite, scenario, candidate_arm, build } = selection;
	const { run_id, arm } = baseline;
	const version = "history.v1",
		limit = 4;
	const selector = { suite, scenario, candidate_arm, build, limit };
	check(
		uuid(run_id) &&
			[arm, metric.name, suite, scenario, candidate_arm].every(publicLabel) &&
			(build === null || publicLabel(build)) &&
			(cursor === undefined ||
				(typeof cursor === "string" && validNextCursor(cursor))),
	);
	const previous = prior.at(-1);
	if (previous)
		check(
			previous.next_cursor === cursor &&
				previous.project_id === project &&
				matches(previous.selector, selector) &&
				matches(previous.metric, metric) &&
				sameArm(previous.baseline, baseline),
		);
	const data = await read<HistoryPage>(
		project,
		"history",
		{
			version,
			baseline: { run_id, arm },
			metric: metric.name,
			candidate_arm,
			build: build ?? undefined,
			limit,
			cursor,
		},
		signal,
	);
	check(
		exact(
			data,
			"version project_id source selector metric baseline points scanned_seals next_cursor",
		) &&
			data.project_id === project &&
			data.source === "client_reported" &&
			data.version === version &&
			matches(data.selector, selector) &&
			matches(data.metric, metric),
	);
	const {
		baseline: base,
		points,
		scanned_seals: scanned,
		next_cursor: next,
	} = data;
	check(
		count(scanned) &&
			scanned > 0 &&
			scanned <= limit &&
			Array.isArray(points) &&
			points.length <= scanned &&
			validNextCursor(next, cursor) &&
			(!next || scanned === limit),
	);
	checkPoint(base, base, metric);
	check(
		base.compatibility === "compatible" &&
			sameArm(base, baseline) &&
			base.build === baseline.build &&
			base.state === baseline.state &&
			base.sealed_at === baseline.sealed_at,
	);
	for (const p of points) {
		checkPoint(p, base, metric);
		check(
			p.arm === candidate_arm &&
				(!build || p.build === build) &&
				!sameArm(p, base),
		);
		if (p.run_id === base.run_id)
			check(p.sealed_at === base.sealed_at && p.state === base.state);
	}
	validateWindows([...prior, data]);
	return data;
}

function validateWindows(pages: HistoryPage[]) {
	const seen = new Set<string>(),
		cursors = new Set<string>();
	let previous: HistoryPoint | undefined;
	for (const page of pages) {
		check(JSON.stringify(page.baseline) === JSON.stringify(pages[0]!.baseline));
		if (page.next_cursor) {
			check(!cursors.has(page.next_cursor));
			cursors.add(page.next_cursor);
		}
		for (const point of page.points) {
			check(
				!seen.has(point.run_id) &&
					(!previous ||
						previous.sealed_at > point.sealed_at ||
						(previous.sealed_at === point.sealed_at &&
							previous.run_id > point.run_id)),
			);
			seen.add(point.run_id);
			previous = point;
		}
	}
}
export function comparisonFor(
	{ baseline, metric }: HistoryPage,
	point: HistoryPoint,
): Selection | undefined {
	if (
		metric.direction === "unordered" ||
		baseline.build === point.build ||
		![baseline, point].every(
			(p) =>
				p.compatibility === "compatible" &&
				p.state === "sealed_complete" &&
				p.denominator > 0 &&
				p.denominator === p.coverage.planned,
		)
	)
		return;
	return {
		version: "comparison.v1",
		baseline: { run_id: baseline.run_id, arm: baseline.arm },
		candidates: [{ run_id: point.run_id, arm: point.arm }],
		metric: metric.name,
	};
}
