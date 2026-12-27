import { createHash } from "node:crypto";
import { z } from "zod";

export function traceUTC(value: string) {
	return value.includes(" ") ? `${value.replace(" ", "T")}Z` : value;
}

export const traceTime = z
	.string()
	.regex(
		/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z| \d\d:\d\d:\d\d(?:\.\d{1,3})?)$/,
	)
	.refine(
		(value) =>
			value.slice(0, 4) >= "1970" &&
			value.slice(0, 4) <= "2299" &&
			z.iso.datetime().safeParse(traceUTC(value)).success,
	);

export function traceCursorBinding(filters: object) {
	return createHash("sha256")
		.update(JSON.stringify(filters))
		.digest("base64url");
}

export type TraceCursorKind = "traces" | "observations" | "trace-observations";

export interface TraceCursor {
	start_time: string;
	id: string;
	trace?: string;
}

interface StoredTraceCursor extends TraceCursor {
	v: 1;
	kind: TraceCursorKind;
	project_id: string;
	trace_id?: string;
	binding?: string;
}

export class InvalidTraceCursorError extends Error {
	constructor() {
		super("Invalid or mismatched trace cursor");
	}
}

export function encodeTraceCursor(
	kind: TraceCursorKind,
	projectId: string,
	cursor: TraceCursor,
	traceId?: string,
	binding?: string,
): string {
	return Buffer.from(
		JSON.stringify({
			v: 1,
			kind,
			project_id: projectId,
			binding,
			...(traceId ? { trace_id: traceId } : {}),
			...cursor,
		}),
	).toString("base64url");
}

export function decodeTraceCursor(
	encoded: string | undefined,
	kind: TraceCursorKind,
	projectId: string,
	traceId?: string,
	binding?: string,
): TraceCursor | undefined {
	if (!encoded) return undefined;
	try {
		const value = JSON.parse(
			Buffer.from(encoded, "base64url").toString("utf8"),
		) as Partial<StoredTraceCursor>;
		if (
			value.v !== 1 ||
			value.kind !== kind ||
			value.project_id !== projectId ||
			value.binding !== binding ||
			value.trace_id !== traceId ||
			typeof value.start_time !== "string" ||
			!traceTime.safeParse(value.start_time).success ||
			typeof value.id !== "string" ||
			value.id.length === 0 ||
			(kind === "observations" &&
				(typeof value.trace !== "string" || !value.trace))
		)
			throw new InvalidTraceCursorError();
		return {
			start_time: value.start_time,
			id: value.id,
			...(kind === "observations" ? { trace: value.trace } : {}),
		};
	} catch {
		throw new InvalidTraceCursorError();
	}
}
