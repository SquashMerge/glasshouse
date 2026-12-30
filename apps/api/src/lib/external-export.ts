import { createHash } from "node:crypto";
import {
	type Attempt,
	type Cell,
	type CreateExternal,
	appendExternal,
	externalManifest,
	uuid,
	validScores,
} from "../schemas/external-evaluation-runs.js";

const format = "external-export.v1";
const projection = "comparison.v1";
const maxBytes = 262_144;
const maxRows = 20;
type History = "latest" | "all";
type Binding = {
	organization_id: string;
	project_id: string;
	run_id: string;
	history: History;
};
type Manifest = CreateExternal["manifest"];
export type ExportHeader = Binding & {
	format: typeof format;
	projection: typeof projection;
	source: "client_reported";
	predecessor_id: string | null;
	created_at: string;
	sealed_at: string;
	state: "sealed_complete" | "sealed_partial";
	definition_count: number;
	item_count: number;
	planned: number;
	manifest: Manifest;
};
export type ExportPlan = Cell & {
	position: number;
	category: string;
	missing: boolean;
	latest_attempt_index: number | null;
	accepted_count: number;
};
export type ExportTrial = {
	position: number;
	attempts: Pick<Attempt, "attempt_index" | "outcome" | "scores">[];
};
type Window<P> = Binding & {
	export_id: string;
	phase: P;
	offset: number;
	limit: number;
};
type Read<P, R> = (
	q: Readonly<Window<P>>,
) => Readonly<Window<P>> & { readonly rows: readonly Immutable<R>[] };
export type ExportEnd = Binding & {
	definition_count: number;
	item_count: number;
	trial_count: number;
	observed_count: number;
	missing_count: number;
	attempt_count: number;
	record_count: number;
};
export type ExportSource = {
	readonly header: Immutable<ExportHeader>;
	readonly end: Readonly<ExportEnd>;
	readPlan: Read<"plan", ExportPlan>;
	readTrials: Read<"trial", ExportTrial>;
};

export type ExportOptions = {
	cursor: string | null;
	limit: number;
	byteLimit?: number;
};
export type ExpectedExport = Binding & { export_id?: string };
type PageSource = Pick<ExportSource, "header" | "end"> & {
	plan: readonly ExportPlan[];
	readTrials(offset: number, limit: number): Promise<readonly ExportTrial[]>;
};
type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
type Phase = "metric_definition" | "item" | "trial";
type Lengths = Record<Phase, number>;

type Failure =
	| "INCOMPLETE_EXPORT"
	| "WRONG_REVISION"
	| "INVALID_MANIFEST"
	| "INVALID_PLAN"
	| "COUNT_MISMATCH"
	| "INVALID_ATTEMPT"
	| "PHASE_ORDER"
	| "INVALID_LIMIT"
	| "RECORD_TOO_LARGE";
class Rejection {
	constructor(readonly code: Failure) {}
}
function check(valid: unknown, code: Failure): asserts valid {
	if (!valid) throw new Rejection(code);
}

// Neither decoder details nor a source exception (including its cause) cross this boundary.
function reject(error: unknown): never {
	const code = error instanceof Rejection ? error.code : "INCOMPLETE_EXPORT";
	const failure = new Error(code);
	failure.stack = code;
	throw failure;
}

function guarded<T>(run: () => T): T {
	try {
		return run();
	} catch (error) {
		reject(error);
	}
}

function within(n: number, min: number, max: number) {
	return Number.isInteger(n) && n >= min && n <= max;
}

function timestamp(s: string) {
	return (
		typeof s === "string" &&
		s.length === 24 &&
		!s.startsWith("0000") &&
		Number.isFinite(Date.parse(s)) &&
		new Date(s).toISOString() === s
	);
}

function canonical(id: string) {
	const result = uuid.safeParse(id);
	check(result.success, "WRONG_REVISION");
	return result.data;
}

function sameScope(expected: Binding, received: Binding) {
	check(
		canonical(received.organization_id) === expected.organization_id &&
			canonical(received.project_id) === expected.project_id &&
			canonical(received.run_id) === expected.run_id &&
			received.history === expected.history,
		"WRONG_REVISION",
	);
}

function read<P extends "plan" | "trial", R>(
	query: Window<P>,
	load: Read<P, R>,
) {
	const page = load(Object.freeze(query));
	sameScope(query, page);
	check(page.export_id === query.export_id, "WRONG_REVISION");
	check(
		page.phase === query.phase &&
			page.offset === query.offset &&
			page.limit === query.limit,
		"PHASE_ORDER",
	);
	check(
		Array.isArray(page.rows) && page.rows.length === query.limit,
		"COUNT_MISMATCH",
	);
	return page.rows;
}

function parseManifest(m: Immutable<Manifest>) {
	check(
		Array.isArray(m.items) &&
			m.items.length <= 10000 &&
			Array.isArray(m.arms) &&
			m.arms.length <= 16 &&
			Array.isArray(m.definitions) &&
			m.definitions.length <= 16,
		"INVALID_MANIFEST",
	);
	if (m.comparison !== undefined)
		check(
			Array.isArray(m.comparison?.metrics) && m.comparison.metrics.length <= 16,
			"INVALID_MANIFEST",
		);
	for (const d of m.definitions) {
		if ("allowed_values" in d)
			check(
				Array.isArray(d.allowed_values) && d.allowed_values.length <= 32,
				"INVALID_MANIFEST",
			);
	}
	const parsed = externalManifest.safeParse(m);
	check(parsed.success, "INVALID_MANIFEST");
	return parsed.data;
}

function digest(parts: string[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function byName(a: { name: string }, b: { name: string }) {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function comparison(c: Manifest["comparison"]) {
	if (c === undefined) return;
	return {
		version: c.version,
		suite: c.suite,
		scenario: c.scenario,
		runner_revision: c.runner_revision,
		scorer_revision: c.scorer_revision,
		corpus_revision: c.corpus_revision,
		treatment: c.treatment,
		pairing: c.pairing,
		denominator: c.denominator,
		metrics: c.metrics
			.map(({ name, version, role, direction, aggregation }) => ({
				name,
				version,
				role,
				direction,
				aggregation,
			}))
			.sort(byName),
	};
}

function pins(m: Manifest) {
	return {
		version: m.version,
		runner: m.runner,
		scorer: m.scorer,
		host: m.host,
		model: m.model,
		options: m.options,
		corpus: m.corpus,
		revision: m.revision,
		protocol: m.protocol,
		arms: m.arms.map(({ arm, build }) => ({ arm, build })),
		comparison: comparison(m.comparison),
	};
}

type Revision = Binding & { export_id: string };
type Slot = Omit<ExportPlan, "accepted_count"> & { count: number };

// Check the entire coordinate space and independent cardinalities once. Keep only
// declaration ordinals and scalar selection facts, not source rows or attempts.
function indexPlan(
	m: Manifest,
	key: Revision,
	planned: number,
	load: ExportSource["readPlan"] | PageSource["plan"],
) {
	if (typeof load !== "function")
		check(load.length === planned, "COUNT_MISMATCH");
	const arms = new Map(m.arms.map((a, i) => [a.arm, i]));
	const items = new Map(m.items.map((item, i) => [item.item_key, i]));
	const seen = new Set<string>();
	const arm = new Uint8Array(planned);
	const item = new Uint16Array(planned);
	const trial = new Uint16Array(planned);
	const missing = new Uint8Array(planned);
	const latest = new Uint8Array(planned);
	const counts = new Uint8Array(planned);
	let observed = 0,
		attempts = 0;
	for (let offset = 0; offset < planned; offset += maxRows) {
		const limit = Math.min(maxRows, planned - offset);
		const rows =
			typeof load === "function"
				? read({ ...key, phase: "plan", offset, limit }, load)
				: load.slice(offset, offset + limit);
		for (let i = 0; i < limit; i++) {
			const p = rows[i]!;
			const n = offset + i;
			const a = arms.get(p.arm),
				b = items.get(p.item_key);
			check(
				p.position === n + 1 &&
					a !== undefined &&
					b !== undefined &&
					p.category === m.items[b]!.category &&
					within(p.trial_index, 0, 9999),
				"INVALID_PLAN",
			);
			const coordinate = `${a}:${b}:${p.trial_index}`;
			check(!seen.has(coordinate), "INVALID_PLAN");
			seen.add(coordinate);
			arm[n] = a;
			item[n] = b;
			trial[n] = p.trial_index;
			const selected = p.latest_attempt_index;
			if (p.missing === true) {
				check(selected === null && p.accepted_count === 0, "INVALID_PLAN");
				missing[n] = 1;
			} else {
				check(
					p.missing === false &&
						selected !== null &&
						within(selected, 0, 7) &&
						within(p.accepted_count, 1, selected + 1),
					"INVALID_PLAN",
				);
				latest[n] = selected;
				counts[n] = key.history === "all" ? p.accepted_count : 1;
				observed++;
				attempts += counts[n]!;
			}
		}
	}
	return {
		observed,
		attempts,
		at(n: number): Slot {
			const declaration = m.items[item[n]!]!;
			return {
				position: n + 1,
				arm: m.arms[arm[n]!]!.arm,
				item_key: declaration.item_key,
				trial_index: trial[n]!,
				category: declaration.category,
				missing: missing[n] === 1,
				latest_attempt_index: missing[n] ? null : latest[n]!,
				count: counts[n]!,
			};
		},
	};
}

function definition(d: Manifest["definitions"][number]) {
	const { name, type } = d;
	if (type === "boolean") return { name, type };
	if (type === "categorical")
		return { name, type, allowed_values: d.allowed_values.slice() };
	return {
		name,
		type,
		unit: d.unit,
		allowed_values: d.allowed_values?.slice(),
	};
}

function score(s: Attempt["scores"][number]) {
	const { name, type, value } = s;
	return type === "numeric"
		? { name, type, value, unit: s.unit }
		: { name, type, value };
}

function trialFields(m: Manifest, p: Slot, row: Immutable<ExportTrial>) {
	const {
		position,
		arm,
		item_key,
		trial_index,
		category,
		missing,
		latest_attempt_index,
		count,
	} = p;
	check(row.position === position, "INVALID_PLAN");
	check(
		Array.isArray(row.attempts) && row.attempts.length === count,
		"INVALID_ATTEMPT",
	);
	const attempts = [];
	let previous = 8;
	for (let i = 0; i < count; i++) {
		const { attempt_index, outcome, scores } = row.attempts[i]!;
		check(
			Array.isArray(scores) &&
				scores.length <= 16 &&
				(i !== 0 || attempt_index === latest_attempt_index) &&
				attempt_index < previous,
			"INVALID_ATTEMPT",
		);
		const result = appendExternal.shape.attempts.element.safeParse({
			arm,
			item_key,
			trial_index,
			attempt_index,
			outcome,
			scores,
		});
		check(result.success && validScores(m, result.data), "INVALID_ATTEMPT");
		attempts.push({
			attempt_index,
			outcome,
			scores: result.data.scores.map(score).sort(byName),
		});
		previous = attempt_index;
	}
	return {
		position,
		arm,
		item_key,
		trial_index,
		category,
		missing,
		latest_attempt_index,
		attempts,
	};
}

function encode(id: string, phase: Phase, offset: number) {
	const binding = digest(["external-position.v1", id, phase, String(offset)]);
	return Buffer.from(JSON.stringify([id, phase, offset, binding])).toString(
		"base64url",
	);
}

function decode(
	cursor: string,
	id: string,
	lengths: Lengths,
): { phase: Phase; offset: number } {
	check(
		typeof cursor === "string" &&
			cursor.length <= 320 &&
			/^[A-Za-z0-9_-]+$/.test(cursor),
		"PHASE_ORDER",
	);
	let parts: unknown;
	try {
		parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch {
		throw new Rejection("PHASE_ORDER");
	}
	check(Array.isArray(parts) && parts.length === 4, "PHASE_ORDER");
	const [revision, phase, offset]: unknown[] = parts;
	check(revision === id, "WRONG_REVISION");
	check(
		(phase === "metric_definition" || phase === "item" || phase === "trial") &&
			typeof offset === "number" &&
			within(offset, 0, lengths[phase] - 1) &&
			encode(id, phase, offset) === cursor,
		"PHASE_ORDER",
	);
	return { phase, offset };
}

function line(record: object) {
	return Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
}

function bindingFor(expected: ExpectedExport) {
	const history = expected.history;
	const organization_id = canonical(expected.organization_id);
	const project_id = canonical(expected.project_id);
	const run_id = canonical(expected.run_id);
	check(history === "latest" || history === "all", "WRONG_REVISION");
	return { organization_id, project_id, run_id, history };
}

function prepare(
	binding: Binding,
	pin: string | undefined,
	{ header: h, end: e }: Pick<ExportSource, "header" | "end">,
	readPlan: ExportSource["readPlan"] | PageSource["plan"],
) {
	const { organization_id, project_id, run_id, history } = binding;
	check(h.format === format && h.projection === projection, "WRONG_REVISION");
	sameScope(binding, h);
	sameScope(binding, e);
	const predecessor_id =
		h.predecessor_id === null ? null : canonical(h.predecessor_id);
	const { source: origin, created_at, sealed_at, state } = h;
	check(
		origin === "client_reported" &&
			predecessor_id !== run_id &&
			(state === "sealed_complete" || state === "sealed_partial") &&
			timestamp(created_at) &&
			timestamp(sealed_at) &&
			created_at <= sealed_at,
		"INVALID_MANIFEST",
	);
	const m = parseManifest(h.manifest);
	const { planned, definition_count, item_count } = h;
	check(
		within(planned, 1, 10000) &&
			definition_count === m.definitions.length &&
			item_count === m.items.length &&
			e.definition_count === definition_count &&
			e.item_count === item_count &&
			e.trial_count === planned &&
			e.record_count === 2 + definition_count + item_count + planned,
		"COUNT_MISMATCH",
	);
	const scope_ref = digest(["external-scope.v1", organization_id, project_id]);
	const export_id = digest([
		"external-revision.v1",
		scope_ref,
		run_id,
		sealed_at,
		state,
		m.version,
		m.revision,
		format,
		projection,
		history,
	]);
	check(pin === undefined || pin === export_id, "WRONG_REVISION");
	const key = { ...binding, export_id };
	const { observed_count, missing_count, attempt_count, record_count } = e;
	const plan = indexPlan(m, key, planned, readPlan);
	check(
		observed_count === plan.observed &&
			missing_count === planned - plan.observed &&
			attempt_count === plan.attempts &&
			(state === "sealed_complete") === (missing_count === 0),
		"COUNT_MISMATCH",
	);
	const common = { format, projection, history, export_id };
	const manifest = {
		kind: "export_manifest",
		...common,
		offset: 0,
		scope_ref,
		run_id,
		source: origin,
		predecessor_id,
		created_at,
		sealed_at,
		state,
		definition_count,
		item_count,
		planned,
		manifest: pins(m),
	};
	const end = line({
		kind: "export_end",
		...common,
		offset: 0,
		definition_count,
		item_count,
		trial_count: planned,
		observed_count,
		missing_count,
		attempt_count,
		record_count,
	});
	const definitions = m.definitions.map(definition).sort(byName);
	const lengths = {
		metric_definition: definition_count,
		item: item_count,
		trial: planned,
	};

	function select({ cursor, limit, byteLimit = maxBytes }: ExportOptions) {
		check(
			within(limit, 1, maxRows) && within(byteLimit, 1, maxBytes),
			"INVALID_LIMIT",
		);
		if (cursor === null) return { phase: null, offset: 0, size: 0, byteLimit };
		const { phase, offset } = decode(cursor, export_id, lengths);
		const size = Math.min(limit, lengths[phase] - offset);
		return { phase, offset, size, byteLimit };
	}

	function render(
		{ phase, offset, size, byteLimit }: ReturnType<typeof select>,
		rows: readonly Immutable<ExportTrial>[],
	): { export_id: string; bytes: Buffer; next_cursor: string | null } {
		if (phase === null) {
			const bytes = line(manifest);
			check(bytes.length <= byteLimit, "RECORD_TOO_LARGE");
			return {
				export_id,
				bytes,
				next_cursor: encode(export_id, "metric_definition", 0),
			};
		}
		if (phase === "trial")
			check(Array.isArray(rows) && rows.length === size, "COUNT_MISMATCH");
		const chunks: Buffer[] = [];
		let total = 0,
			next = offset,
			fitting = true;
		for (let i = 0; i < size; i++) {
			const ordinal = offset + i;
			const fields =
				phase === "trial"
					? trialFields(m, plan.at(ordinal), rows[i]!)
					: phase === "item"
						? {
								item_key: m.items[ordinal]!.item_key,
								category: m.items[ordinal]!.category,
							}
						: definitions[ordinal]!;
			// Validate the whole fetched trial window, but emit only a fitting prefix.
			if (!fitting) continue;
			const bytes = line({
				kind: phase,
				...common,
				offset: ordinal,
				...fields,
			});
			// The trailer travels with the final trial; there is no terminal cursor.
			const last = phase === "trial" && ordinal + 1 === planned;
			const cost = bytes.length + (last ? end.length : 0);
			if (total + cost > byteLimit) {
				if (phase !== "trial") break;
				fitting = false;
				continue;
			}
			chunks.push(bytes);
			if (last) chunks.push(end);
			total += cost;
			next++;
		}
		check(next > offset, "RECORD_TOO_LARGE");
		const nextPhase =
			phase === "metric_definition"
				? "item"
				: phase === "item"
					? "trial"
					: null;
		const next_cursor =
			next < lengths[phase]
				? encode(export_id, phase, next)
				: nextPhase && encode(export_id, nextPhase, 0);
		return { export_id, bytes: Buffer.concat(chunks, total), next_cursor };
	}
	return { key, select, render };
}

export function openExternalExport(
	expected: ExpectedExport,
	source: ExportSource,
) {
	return guarded(() => {
		const { readPlan, readTrials } = source;
		check(
			typeof readPlan === "function" && typeof readTrials === "function",
			"INCOMPLETE_EXPORT",
		);
		const { key, select, render } = prepare(
			bindingFor(expected),
			expected.export_id,
			source,
			readPlan,
		);
		return {
			export_id: key.export_id,
			page: (options: ExportOptions) =>
				guarded(() => {
					const page = select(options);
					const { phase, offset, size } = page;
					const rows =
						phase === "trial"
							? read({ ...key, phase, offset, limit: size }, readTrials)
							: [];
					return render(page, rows);
				}),
		};
	});
}

// A transaction supplies one bounded plan and owns the trial query. Never
// return a writer or a deferred read to the caller of this single-page bridge.
export async function projectExternalExportPage(
	expected: ExpectedExport,
	options: ExportOptions,
	load: (binding: Readonly<Binding>) => Promise<PageSource>,
) {
	try {
		const binding = Object.freeze(bindingFor(expected));
		const pin = expected.export_id;
		const { cursor, limit, byteLimit } = options;
		const source = await load(binding);
		const { select, render } = prepare(binding, pin, source, source.plan);
		const page = select({ cursor, limit, byteLimit });
		const rows =
			page.phase === "trial"
				? await source.readTrials(page.offset, page.size)
				: [];
		return render(page, rows);
	} catch (error) {
		reject(error);
	}
}
