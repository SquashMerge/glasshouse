import { createRoute, z } from "@hono/zod-openapi";
import type { Context, Env } from "hono";
import {
	EvidenceError,
	externalEvidence,
	type ExternalOperation,
} from "../db/external-evaluation-runs.js";
import { prepareExternalExportPage } from "../db/external-export.js";
import { AuthenticationError } from "../db/local-sessions.js";
import { pgPool } from "../db/postgres.js";
import { logger } from "../lib/logger.js";
import { ErrorEnvelope, IdParam } from "../schemas/common.js";
import {
	compareExternalRequest,
	externalComparisonResponse,
} from "../schemas/external-comparison.js";
import {
	appendExternal,
	createExternal,
	externalBatchReceipt,
	externalHeaders,
	externalPage,
	externalReceipt,
	externalRun,
	externalRuns,
	externalScope,
	externalTrials,
	sealExternal,
} from "../schemas/external-evaluation-runs.js";
import { externalHistory, historyQuery } from "../schemas/external-history.js";
import {
	externalRevisionStatus,
	revisionIndeterminate,
	revisionStatusQuery,
} from "../schemas/external-revision-status.js";
import { TenantScopeError, trustedTenant } from "../tenancy.js";

const root = "/v1/external-evaluation-runs";
const tags = ["external-evaluation-runs"];
const content = (schema: z.ZodType) => ({ "application/json": { schema } });
const response = (description: string, schema: z.ZodType = ErrorEnvelope) => ({
	description,
	content: content(schema),
});
const errors = {
	400: response("Invalid request, plan, score or cursor"),
	401: response("Authentication required"),
	404: response("Project or evidence unavailable"),
	500: response("Request failed"),
};
const writeErrors = {
	...errors,
	403: response("Origin or CSRF failure"),
	409: response("Retry, attempt or seal conflict"),
	413: response("Request exceeds the byte limit"),
};
const write = (schema: z.ZodType) => ({
	query: externalScope,
	headers: externalHeaders,
	body: { required: true, content: content(schema) },
});
type EvidenceContext<Body> = Context<
	Env,
	string,
	{
		out: {
			query: z.infer<typeof externalPage>;
			param: z.infer<typeof IdParam>;
			header: z.infer<typeof externalHeaders>;
			json: Body;
		};
	}
>;

function handle<Body = never>(
	operation: (c: EvidenceContext<Body>) => ExternalOperation,
) {
	return async (c: EvidenceContext<Body>) => {
		const op = operation(c);
		try {
			const page = c.req.valid("query");
			const query = new URL(c.req.url).searchParams;
			const header = c.req.header("x-glasshouse-project-id");
			if (
				(op.kind === "revision-status" &&
					c.req.header("idempotency-key") !== undefined) ||
				(header !== undefined && header.toLowerCase() !== page.project_id) ||
				query.size !== new Set(query.keys()).size
			)
				throw new EvidenceError(400);

			const result = await externalEvidence(
				pgPool(),
				trustedTenant(c),
				page,
				op,
			);
			if (op.kind === "history") {
				const body = JSON.stringify(result);
				if (Buffer.byteLength(body) > 256 * 1024) throw new EvidenceError(413);
				return c.body(body, 200, { "Content-Type": "application/json" });
			}
			const created =
				(op.kind === "create" || op.kind === "append") &&
				"replayed" in result &&
				!result.replayed;
			return c.json(result, created ? 201 : 200);
		} catch (cause) {
			if (
				op.kind === "revision-status" &&
				(cause as { code?: string })?.code === "57014"
			)
				return c.json({ status: "indeterminate", retryable: true }, 503);
			const status =
				cause instanceof EvidenceError
					? cause.status
					: (cause as { code?: string })?.code === "23505"
						? 409
						: 500;
			if (status === 500)
				logger.error("external_evaluation.request_failed", undefined, {
					operation: op.kind,
				});
			const code = {
				400: "BAD_REQUEST",
				404: "NOT_FOUND",
				409: "CONFLICT",
				413: "PAYLOAD_TOO_LARGE",
				500: "INTERNAL",
			}[status];
			return c.json(
				{
					code,
					message:
						status === 404
							? "Evidence unavailable"
							: "External evaluation request failed",
				},
				status,
			);
		}
	};
}

const exportQuery = externalPage.extend({
	format: z.literal("external-export.v1"),
	projection: z.literal("comparison.v1"),
	history: z.enum(["latest", "all"]),
	byte_limit: z
		.string()
		.regex(/^[1-9][0-9]{0,5}$/)
		.refine((value) => Number(value) <= 262144)
		.optional()
		.openapi({
			description:
				"1–262144 UTF-8 bytes, including LFs and any trailer. Defaults to 262144.",
		}),
});

const exportPage = createRoute({
	method: "get",
	path: `${root}/{id}/export`,
	tags,
	operationId: "exportExternalRunPage",
	summary: "Prepare one Admin-only JSONL page of a sealed client-reported run",
	description:
		"Omit cursor for the manifest. Follow X-Glasshouse-Next-Cursor until absent. Limit defaults to 20 data records; the last trial includes export_end. Each prepared page is audited, including retries.",
	request: { params: IdParam, query: exportQuery },
	responses: {
		200: {
			description:
				"Whole UTF-8 records, not a complete artifact until the trailer",
			headers: z.object({
				"Cache-Control": z.literal("no-store"),
				"Content-Disposition": z.literal(
					'attachment; filename="external-evidence.jsonl"',
				),
				"X-Glasshouse-Export-Id": z.string().regex(/^[0-9a-f]{64}$/),
				"X-Glasshouse-Next-Cursor": externalPage.shape.cursor,
			}),
			content: {
				"application/x-ndjson": {
					schema: z.string().openapi({ type: "string", format: "binary" }),
				},
			},
		},
		...errors,
		403: response("Origin verification failed"),
		409: response("Run is not sealed"),
		413: response(
			"First record or final trial and trailer exceed the byte limit",
		),
	},
});

async function handleExport(
	c: Context<
		Env,
		string,
		{
			out: {
				query: z.infer<typeof exportQuery>;
				param: z.infer<typeof IdParam>;
			};
		}
	>,
) {
	const page = c.req.valid("query");
	const query = new URL(c.req.url).searchParams;
	const header = c.req.header("x-glasshouse-project-id");
	if (
		c.req.method !== "GET" ||
		query.size !== new Set(query.keys()).size ||
		query.size !== Object.keys(page).length ||
		(header !== undefined && header.toLowerCase() !== page.project_id)
	)
		return c.json(
			{ code: "BAD_REQUEST", message: "Request validation failed" },
			400,
		);
	try {
		const result = await prepareExternalExportPage(
			pgPool(),
			trustedTenant(c),
			{
				project_id: page.project_id,
				run_id: c.req.valid("param").id.toLowerCase(),
				history: page.history,
			},
			{
				cursor: page.cursor ?? null,
				limit: Number(page.limit ?? 20),
				byteLimit: Number(page.byte_limit ?? 262144),
			},
		);
		return new Response(result.bytes, {
			headers: {
				"Content-Type": "application/x-ndjson",
				"Cache-Control": "no-store",
				"Content-Disposition": 'attachment; filename="external-evidence.jsonl"',
				"X-Glasshouse-Export-Id": result.export_id,
				...(result.next_cursor
					? { "X-Glasshouse-Next-Cursor": result.next_cursor }
					: {}),
			},
		});
	} catch (cause) {
		if (cause instanceof AuthenticationError)
			return c.json(
				{ code: "UNAUTHORIZED", message: "Authentication required" },
				401,
			);
		const status =
			cause instanceof TenantScopeError
				? 404
				: cause instanceof EvidenceError
					? cause.status
					: 500;
		if (status === 500)
			logger.error("external_evaluation.request_failed", undefined, {
				operation: "export",
			});
		const [code, message] = {
			400: ["BAD_REQUEST", "Request validation failed"],
			404: ["NOT_FOUND", "Project is not available"],
			409: ["CONFLICT", "Run must be sealed"],
			413: ["PAYLOAD_TOO_LARGE", "Record exceeds the byte limit"],
			500: ["INTERNAL", "External evaluation request failed"],
		}[status];
		return c.json({ code, message }, status);
	}
}

export const externalEvaluationRoutes = [
	[exportPage, handleExport],
	[
		createRoute({
			method: "post",
			path: `${root}/compare`,
			tags,
			operationId: "compareExternalRuns",
			summary:
				"Compare sealed client-reported arms (read-only; no gate or execution)",
			request: {
				query: externalScope,
				body: { required: true, content: content(compareExternalRequest) },
			},
			responses: {
				200: response(
					"Sealed evidence, including descriptive mismatches",
					externalComparisonResponse,
				),
				...errors,
				403: response("Origin or CSRF failure"),
				409: response("Selection still uploading"),
				413: response("Request or response exceeds the byte limit"),
			},
		}),
		handle<z.infer<typeof compareExternalRequest>>((c) => ({
			kind: "compare",
			input: c.req.valid("json"),
		})),
	],
	[
		createRoute({
			method: "post",
			path: `${root}/history`,
			tags,
			operationId: "readExternalHistory",
			summary: "Read advisory history for one named arm across retained seals",
			request: {
				query: externalScope,
				body: { required: true, content: content(historyQuery) },
			},
			responses: {
				200: response(
					"Live seal window; follow next_cursor even when points is empty",
					externalHistory,
				),
				...errors,
				403: response("Origin or CSRF failure"),
				409: response("Baseline still uploading"),
				413: response("Request or response exceeds the byte limit"),
			},
		}),
		handle<z.infer<typeof historyQuery>>((c) => ({
			kind: "history",
			input: c.req.valid("json"),
		})),
	],
	[
		createRoute({
			method: "post",
			path: `${root}/revision-status`,
			tags,
			operationId: "readExternalRevisionStatus",
			summary:
				"Read the latest started exact declared arm build, not a test verdict",
			request: {
				query: externalScope,
				body: { required: true, content: content(revisionStatusQuery) },
			},
			responses: {
				200: response(
					"Retained client-reported recording state at lookup time",
					externalRevisionStatus,
				),
				...errors,
				403: response("Origin or CSRF failure"),
				413: response("Request exceeds the byte limit"),
				503: response(
					"Lookup cancelled; retry for a new observation",
					revisionIndeterminate,
				),
			},
		}),
		handle<z.infer<typeof revisionStatusQuery>>((c) => ({
			kind: "revision-status",
			input: c.req.valid("json"),
		})),
	],
	[
		createRoute({
			method: "post",
			path: root,
			tags,
			summary: "Pin client-reported evidence, not a managed execution",
			request: write(createExternal),
			responses: {
				201: response("Created", externalReceipt),
				200: response("Replay", externalReceipt),
				...writeErrors,
			},
		}),
		handle<z.infer<typeof createExternal>>((c) => ({
			kind: "create",
			key: c.req.valid("header")["idempotency-key"],
			input: c.req.valid("json"),
		})),
	],
	[
		createRoute({
			method: "get",
			path: root,
			tags,
			summary: "List external evidence newest first",
			request: { query: externalPage },
			responses: { 200: response("Run summaries", externalRuns), ...errors },
		}),
		handle(() => ({ kind: "list" })),
	],
	[
		createRoute({
			method: "get",
			path: `${root}/{id}`,
			tags,
			summary: "Read the immutable manifest and current coverage",
			request: { params: IdParam, query: externalScope },
			responses: { 200: response("Run detail", externalRun), ...errors },
		}),
		handle((c) => ({
			kind: "detail",
			id: c.req.valid("param").id.toLowerCase(),
		})),
	],
	[
		createRoute({
			method: "get",
			path: `${root}/{id}/trials`,
			tags,
			summary:
				"Read planned cells with attempts newest index first; unresolved trace references are null",
			request: { params: IdParam, query: externalPage },
			responses: {
				200: response("Trials in plan order", externalTrials),
				...errors,
			},
		}),
		handle((c) => ({
			kind: "trials",
			id: c.req.valid("param").id.toLowerCase(),
		})),
	],
	[
		createRoute({
			method: "post",
			path: `${root}/{id}/attempts/batch`,
			tags,
			summary: "Append an atomic batch of terminal attempts",
			request: { params: IdParam, ...write(appendExternal) },
			responses: {
				201: response("Accepted", externalBatchReceipt),
				200: response("Replay", externalBatchReceipt),
				...writeErrors,
			},
		}),
		handle<z.infer<typeof appendExternal>>((c) => ({
			kind: "append",
			id: c.req.valid("param").id.toLowerCase(),
			key: c.req.valid("header")["idempotency-key"],
			attempts: c.req.valid("json").attempts,
		})),
	],
	[
		createRoute({
			method: "post",
			path: `${root}/{id}/seal`,
			tags,
			summary: "Seal complete or explicitly partial evidence",
			request: { params: IdParam, ...write(sealExternal) },
			responses: {
				200: response("Sealed or replayed", externalReceipt),
				...writeErrors,
			},
		}),
		handle<z.infer<typeof sealExternal>>((c) => ({
			kind: "seal",
			id: c.req.valid("param").id.toLowerCase(),
			key: c.req.valid("header")["idempotency-key"],
			mode: c.req.valid("json").mode,
		})),
	],
] as const;
