import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { pgPool } from "../db/postgres.js";
import {
	getApiScore,
	getApiScorePresence,
	listApiScores,
	recordApiScore,
} from "../db/scores.js";
import { ErrorEnvelope, IdParam } from "../schemas/common.js";
import {
	Score,
	ScoreCreate,
	ScoreHeader,
	ScoreList,
	ScoreListQuery,
	ScorePresence,
	ScorePresenceQuery,
	ScoreProject,
} from "../schemas/scores.js";
import { TenantScopeError, trustedTenant } from "../tenancy.js";

const tag = "scores";
const error = (description: string) => ({
	description,
	content: { "application/json": { schema: ErrorEnvelope } },
});
const errors = {
	400: error("Invalid request"),
	401: error("Authentication required"),
	404: error("Project, operation, target or score unavailable"),
};
const ok = {
	description: "External score",
	content: { "application/json": { schema: Score } },
};
function scope(c: Context, projectId: string) {
	const tenant = trustedTenant(c);
	if (tenant.ingestCredential)
		throw new TenantScopeError("Project is not available");
	return { ...tenant, projectId };
}
function unavailable(c: Context, cause?: unknown) {
	if (cause && !(cause instanceof TenantScopeError)) throw cause;
	return c.json(
		{ code: "NOT_FOUND", message: "Resource is not available" },
		404,
	);
}

export const createScore = createRoute({
	method: "post",
	path: "/v1/scores",
	tags: [tag],
	summary: "Record an external score",
	description:
		"Requires curation_write in an active Project, not an ingestion credential. Maximum 4096 JSON bytes. A new key requires visible telemetry in that Project, including the exact parent trace for an Observation. Same Actor and Project retries compare the typed request without rechecking telemetry. No metadata or caller-supplied provenance.",
	request: {
		headers: ScoreHeader,
		query: z.strictObject({}),
		body: {
			required: true,
			content: { "application/json": { schema: ScoreCreate } },
		},
	},
	responses: {
		200: { ...ok, description: "Identical replay" },
		201: {
			description: "Score recorded",
			content: { "application/json": { schema: Score } },
		},
		...errors,
		403: error("Origin or CSRF verification failed"),
		409: error("Idempotency key used with a different request"),
		413: error("Request too large"),
		503: error("Telemetry lookup unavailable"),
	},
});
export async function handleCreateScore(
	c: Parameters<RouteHandler<typeof createScore>>[0],
) {
	try {
		const body = c.req.valid("json");
		const result = await recordApiScore(
			pgPool(),
			scope(c, body.project_id),
			body,
			c.req.valid("header")["idempotency-key"],
		);
		if (result.status === 404) return unavailable(c);
		if (result.status === 409)
			return c.json(
				{ code: "CONFLICT", message: "Idempotency key already used" },
				409,
			);
		if (result.status === 503)
			return c.json(
				{
					code: "SERVICE_UNAVAILABLE",
					message: "Telemetry lookup unavailable",
				},
				503,
			);
		return c.json(result.score, result.status);
	} catch (cause) {
		return unavailable(c, cause);
	}
}

export const getScorePresence = createRoute({
	method: "get",
	path: "/v1/scores/targets/presence",
	tags: [tag],
	summary: "Check for external scores on a Trace and specified Observations",
	description:
		"Requires product_read. Returns whether the Trace itself has external scores and only requested Observation IDs with their own scores. Does not check telemetry availability.",
	request: { query: ScorePresenceQuery },
	responses: {
		200: {
			description: "Exact external score presence",
			content: { "application/json": { schema: ScorePresence } },
		},
		...errors,
	},
});
export async function handleGetScorePresence(
	c: Parameters<RouteHandler<typeof getScorePresence>>[0],
) {
	try {
		const query = c.req.valid("query");
		const presence = await getApiScorePresence(
			pgPool(),
			scope(c, query.project_id),
			query.trace_id,
			query.observation_ids?.split(",") ?? [],
		);
		c.header("Cache-Control", "private, no-store");
		return c.json(presence);
	} catch (cause) {
		return unavailable(c, cause);
	}
}

export const getScore = createRoute({
	method: "get",
	path: "/v1/scores/{id}",
	tags: [tag],
	summary: "Get an external score in an active Project",
	request: { params: IdParam, query: ScoreProject },
	responses: { 200: ok, ...errors },
});
export async function handleGetScore(
	c: Parameters<RouteHandler<typeof getScore>>[0],
) {
	try {
		const score = await getApiScore(
			pgPool(),
			scope(c, c.req.valid("query").project_id),
			c.req.valid("param").id,
		);
		return score ? c.json(score) : unavailable(c);
	} catch (cause) {
		return unavailable(c, cause);
	}
}

export const listScores = createRoute({
	method: "get",
	path: "/v1/scores",
	tags: [tag],
	summary: "List external scores in an active Project",
	description:
		"Requires product_read. Exact, case-sensitive filters. trace_id includes Observation scores unless target_type=trace. observation_id requires trace_id. Newest first, then descending score ID. Reuse next_cursor only with the same Project and filters. Live traversal, not a snapshot.",
	request: { query: ScoreListQuery },
	responses: {
		200: {
			description: "Score page",
			content: { "application/json": { schema: ScoreList } },
		},
		...errors,
	},
});
export async function handleListScores(
	c: Parameters<RouteHandler<typeof listScores>>[0],
) {
	try {
		const query = c.req.valid("query");
		const page = await listApiScores(
			pgPool(),
			scope(c, query.project_id),
			query,
		);
		if (!page)
			return c.json(
				{ code: "BAD_REQUEST", message: "Invalid score cursor" },
				400,
			);
		return c.json(page);
	} catch (cause) {
		return unavailable(c, cause);
	}
}
