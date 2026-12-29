import { createRoute, type RouteHandler } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { ch } from "../db/clickhouse.js";
import { AuthenticationError } from "../db/local-sessions.js";
import { pgPool } from "../db/postgres.js";
import { readSessionUsage } from "../db/session-usage.js";
import { canonicalBasicAuthSubject } from "../middleware/auth.js";
import { type ErrorCode, ErrorEnvelope } from "../schemas/common.js";
import {
	failures,
	SessionUsage,
	sessionUsageExample,
	SessionUsageQuery,
} from "../schemas/session-usage.js";
import {
	resolveTenantProject,
	TenantScopeError,
	trustedTenant,
	withActiveAuthorizedProjectLock,
} from "../tenancy.js";

const keys = Object.keys(SessionUsageQuery.shape);
const exactSelectors: MiddlewareHandler = async (c, next) => {
	const params = new URL(c.req.url).searchParams;
	if (
		c.req.header("x-glasshouse-project-id") !== undefined ||
		params.size !== keys.length ||
		keys.some((key) => params.getAll(key).length !== 1)
	)
		return c.json(
			{ code: "BAD_REQUEST", message: "Request validation failed" },
			400,
		);
	await next();
};

function errorResponse(code: ErrorCode, message: string) {
	return {
		description: message,
		content: {
			"application/json": { schema: ErrorEnvelope, example: { code, message } },
		},
	};
}
export const getSessionUsage = createRoute({
	method: "get",
	path: "/v1/session-usage",
	tags: ["traces"],
	summary: "Read reported tokens for one retained session window",
	description:
		"Requires active Project product_read. Supply exactly these four parameters once each, without paging or other scope selectors. Inclusive millisecond start bounds may be equal or at most seven days apart. Full retained Trace topology can withhold matching reports. The 16 KiB summary is live, private and not a bill. Query strings can appear in browser and proxy logs.",
	middleware: exactSelectors,
	request: { query: SessionUsageQuery },
	responses: {
		200: {
			description: "Completed scan",
			content: {
				"application/json": {
					schema: SessionUsage,
					example: sessionUsageExample,
				},
			},
		},
		400: errorResponse("BAD_REQUEST", "Request validation failed"),
		401: errorResponse("UNAUTHORIZED", "Authentication required"),
		404: errorResponse("NOT_FOUND", "Project is not available"),
		413: failures.budget_exceeded.response,
		500: errorResponse("INTERNAL", "Session usage read failed"),
		503: failures.resource_exhausted.response,
		504: failures.deadline_exceeded.response,
	},
});

export async function handleSessionUsage(
	c: Parameters<RouteHandler<typeof getSessionUsage>>[0],
): Promise<Response> {
	const { signal } = c.req.raw;
	try {
		signal.throwIfAborted();
		const query = c.req.valid("query");
		const tenant = trustedTenant(c);
		if (tenant.ingestCredential) throw new AuthenticationError();
		const scope = await resolveTenantProject(
			pgPool(),
			tenant,
			query.project_id,
			"product_read",
		);
		signal.throwIfAborted();
		const response = await withActiveAuthorizedProjectLock(
			pgPool(),
			scope,
			async (client) => {
				signal.throwIfAborted();
				// The helper rechecks product_read after locking membership and Project.
				// Also check identity and time-based expiry after any row waits, without taking locks out of order.
				const identity = scope.sessionId
					? await client.query(
							"SELECT 1 FROM local_sessions WHERE organization_id=$1 AND actor_id=$2 AND id=$3 AND revoked_at IS NULL AND expires_at > clock_timestamp()",
							[scope.organizationId, scope.actorId, scope.sessionId],
						)
					: await client.query(
							"SELECT 1 FROM actor_identities WHERE organization_id=$1 AND actor_id=$2 AND provider_namespace='basic:v1' AND canonical_subject=$3",
							[
								scope.organizationId,
								scope.actorId,
								canonicalBasicAuthSubject(scope.actor),
							],
						);
				if (!identity.rowCount) throw new AuthenticationError();
				signal.throwIfAborted();
				const result = await readSessionUsage(
					ch(),
					{
						organization_id: scope.organizationId,
						project_id: scope.projectId,
						session_id: query["filter[session_id]"],
						time_from: query["filter[time.from]"],
						time_to: query["filter[time.to]"],
					},
					signal,
				);
				signal.throwIfAborted();
				if (result.status === "unavailable") {
					const status = {
						budget_exceeded: 413,
						resource_exhausted: 503,
						deadline_exceeded: 504,
					} as const;
					return c.json(failures[result.reason].body, status[result.reason]);
				}
				const body = JSON.stringify(SessionUsage.parse(result));
				if (Buffer.byteLength(body) > 16 * 1024)
					return c.json(failures.budget_exceeded.body, 413);
				return c.body(body, 200, { "Content-Type": "application/json" });
			},
			"product_read",
			1000,
		);
		signal.throwIfAborted();
		return response;
	} catch (error) {
		// Hono only handles Error instances. Never propagate arbitrary caller data as the rejection.
		if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
		if (error instanceof AuthenticationError)
			return c.json(
				{ code: "UNAUTHORIZED", message: "Authentication required" },
				401,
			);
		if (error instanceof TenantScopeError)
			return c.json(
				{ code: "NOT_FOUND", message: "Project is not available" },
				404,
			);
		if (
			error instanceof Error &&
			"code" in error &&
			["55P03", "53300", "40P01", "40001"].includes(String(error.code))
		)
			return c.json(failures.resource_exhausted.body, 503);
		return c.json(
			{ code: "INTERNAL", message: "Session usage read failed" },
			500,
		);
	}
}
