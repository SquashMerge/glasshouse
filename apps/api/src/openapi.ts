import { OpenAPIHono } from "@hono/zod-openapi";
import { apiReference } from "@scalar/hono-api-reference";
import type { Context } from "hono";
import { healthRoute, handleHealth } from "./routes/health.js";
import { pgPool } from "./db/postgres.js";
import {
	resolveTenantProject,
	TenantScopeError,
	trustedTenant,
} from "./tenancy.js";
import { authRoutes } from "./routes/auth.js";
import { localAccountRoutes } from "./routes/local-accounts.js";
import { otlpIngestRoute, handleOtlpIngest } from "./routes/otlp.js";
import {
	ingestLogsRoute,
	handleIngestLogs,
	listLogsRoute,
	handleListLogs,
} from "./routes/logs.js";
import {
	ingestMetrics,
	listMetrics,
	handleListMetrics,
} from "./routes/metrics.js";

import {
	createExperiment,
	handleCreateExperiment,
	listExperiments,
	handleListExperiments,
	getExperiment,
	handleGetExperiment,
	getExperimentResults,
	handleGetExperimentResults,
	getExperimentSummary,
	handleGetExperimentSummary,
	getExperimentEvents,
	handleGetExperimentEvents,
	cancelExperiment,
	handleCancelExperiment,
} from "./routes/experiments.js";
import {
	createEvaluationRoute,
	archiveEvaluationRoute,
	restoreEvaluationRoute,
	tombstoneEvaluationRoute,
	handleCreateEvaluation,
	handleArchiveEvaluation,
	handleRestoreEvaluation,
	handleTombstoneEvaluation,
	getEvaluationDraftRoute,
	handleGetEvaluationDraft,
	getEvaluationRoute,
	handleGetEvaluation,
	handleListEvaluations,
	handleListEvaluationVersions,
	handleGetEvaluationVersion,
	handleListEvaluationLegacyLinks,
	handlePublishEvaluationDraft,
	handlePutEvaluationDraft,
	listEvaluationsRoute,
	listEvaluationVersionsRoute,
	getEvaluationVersionRoute,
	listEvaluationLegacyLinksRoute,
	publishEvaluationDraftRoute,
	putEvaluationDraftRoute,
	startEvaluationRunRoute,
	handleStartEvaluationRun,
	listEvaluationRunsRoute,
	handleListEvaluationRuns,
	compareEvaluationRunsRoute,
	handleCompareEvaluationRuns,
	getEvaluationRunEvidenceRoute,
	handleGetEvaluationRunEvidence,
	getEvaluationRunRoute,
	handleGetEvaluationRun,
	cancelEvaluationRunRoute,
	handleCancelEvaluationRun,
	retryEvaluationRunRoute,
	handleRetryEvaluationRun,
	getEvaluationRunEventsRoute,
	handleGetEvaluationRunEvents,
} from "./routes/evaluations.js";
import {
	getAgentIntrospectionRoute,
	handleGetAgentIntrospection,
	handlePutAgentIntrospection,
	putAgentIntrospectionRoute,
} from "./routes/agent-introspection.js";
import { agentIntrospectionValidationCategory } from "./schemas/agent-introspection.js";
import { externalEvaluationRoutes } from "./routes/external-evaluation-runs.js";
import {
	createEvaluationGateApprovalRoute,
	getEvaluationGateApprovalRoute,
	getEvaluationGateRunRoute,
	listEvaluationGateApprovalHistoryRoute,
	handleCreateEvaluationGateApproval,
	handleGetEvaluationGateApproval,
	handleGetEvaluationGateRun,
	handleListEvaluationGateApprovalHistory,
	handleListEvaluationGateApprovals,
	handleListEvaluationGateRuns,
	handleRevokeEvaluationGateApproval,
	handleStartEvaluationGate,
	listEvaluationGateApprovalsRoute,
	listEvaluationGateRunsRoute,
	revokeEvaluationGateApprovalRoute,
	startEvaluationGateRoute,
} from "./routes/evaluation-gates.js";
import {
	listTraces,
	handleListTraces,
	getTrace,
	handleGetTrace,
	listObservations,
	handleListObservations,
} from "./routes/traces.js";
import { getSessionUsage, handleSessionUsage } from "./routes/session-usage.js";
import {
	streamTraceEvents,
	handleStreamTraceEvents,
	streamObservationEvents,
	handleStreamObservationEvents,
	streamTraceDetailEvents,
	handleStreamTraceDetailEvents,
} from "./routes/trace-events.js";
import {
	listPrompts,
	handleListPrompts,
	createPrompt,
	handleCreatePrompt,
	getPrompt,
	handleGetPrompt,
	listPromptVersions,
	handleListPromptVersions,
	createPromptVersion,
	handleCreatePromptVersion,
	renderPrompt,
	handleRenderPrompt,
	previewPrompt,
	handlePreviewPrompt,
	deletePrompt,
	handleDeletePrompt,
	rollbackLatestPromptVersion,
	handleRollbackLatestPromptVersion,
} from "./routes/prompts.js";
import {
	getOrganizationUsageRoute,
	handleOrganizationUsage,
} from "./routes/organization-usage.js";
import {
	archiveProject,
	createProject,
	deleteProject,
	getProjectDeletionStatus,
	getMe,
	getProject,
	handleArchiveProject,
	handleCreateProject,
	handleDeleteProject,
	handleGetProjectDeletionStatus,
	handleGetMe,
	handleGetProject,
	handleGetProjectAuditEvents,
	handleListProjects,
	handleRestoreProject,
	handleUpdateProject,
	handleSetDefaultProject,
	listProjectAuditEvents,
	listProjects,
	restoreProject,
	setDefaultProject,
	updateProject,
} from "./routes/projects.js";
import {
	handleListAdminActors,
	handleListAdminAuditEvents,
	handleRecoverAdmin,
	handleSetAdminActorRole,
	listAdminActors,
	listAdminAuditEvents,
	recoverAdmin,
	setAdminActorRole,
} from "./routes/admin-access.js";
import { auditLogRoute, handleListAuditEvents } from "./routes/audit-log.js";
import {
	createOtlpCredential,
	handleCreateOtlpCredential,
	handleListOtlpCredentials,
	handleRevokeOtlpCredential,
	handleRotateOtlpCredential,
	listOtlpCredentials,
	revokeOtlpCredential,
	rotateOtlpCredential,
} from "./routes/otlp-credentials.js";
import {
	createBenchmarkSuiteRoute,
	listBenchmarkSuites,
	listBenchmarkRunsRoute,
	createBenchmarkRunRoute,
	handleListBenchmarkSuites,
	handleCreateBenchmarkSuite,
	handleListBenchmarkRuns,
	handleCreateBenchmarkRun,
} from "./routes/benchmarks.js";
import {
	getPromptProvenance,
	handleGetPromptProvenance,
} from "./routes/prompt-provenance.js";
import {
	startOptimization,
	getActiveOptimization,
	getLatestOptimization,
	listOptimizationActivities,
	getOptimization,
	promoteOptimization,
	stopOptimization,
	optimizationEvents,
	handleStart,
	handleGetActive,
	handleGetLatest,
	handleListActivities,
	handleGet,
	handlePromote,
	handleStop,
	handleEvents,
} from "./routes/prompt-optimizations.js";
import {
	listDatasets,
	handleListDatasets,
	createDataset,
	handleCreateDataset,
	getDataset,
	handleGetDataset,
	listDatasetItems,
	handleListDatasetItems,
	listPublishedDatasetItems,
	handleListPublishedDatasetItems,
	addDatasetItem,
	handleAddDatasetItem,
	deleteDatasetItem,
	handleDeleteDatasetItem,
	getDatasetBySlug,
	handleGetDatasetBySlug,
	patchDatasetBySlug,
	handlePatchDatasetBySlug,
	createDatasetDraft,
	handleCreateDatasetDraft,
	getDatasetDraft,
	handleGetDatasetDraft,
	validateDatasetDraft,
	handleValidateDatasetDraft,
	importDatasetDraftItems,
	handleImportDatasetDraftItems,
	captureDatasetDraftItem,
	handleCaptureDatasetDraftItem,
	reorderDatasetDraftItems,
	handleReorderDatasetDraftItems,
	putDatasetDraftItem,
	handlePutDatasetDraftItem,
	reviewDatasetDraftItem,
	handleReviewDatasetDraftItem,
	listDatasetDraftItemRevisions,
	handleListDatasetDraftItemRevisions,
	deleteDatasetDraftItem,
	handleDeleteDatasetDraftItem,
	archiveDataset,
	handleArchiveDataset,
	restoreDataset,
	handleRestoreDataset,
	tombstoneDataset,
	handleTombstoneDataset,
	exportDataset,
	handleExportDataset,
	discardDatasetDraft,
	handleDiscardDatasetDraft,
	publishDatasetDraft,
	handlePublishDatasetDraft,
	listDatasetVersions,
	handleListDatasetVersions,
	getDatasetVersion,
	handleGetDatasetVersion,
} from "./routes/datasets.js";

import {
	createFeedbackRoute,
	handleCreateFeedback,
	listFeedbackRoute,
	handleListFeedback,
	getOwnFeedbackRoute,
	handleGetOwnFeedback,
	promoteFeedbackRoute,
	handlePromoteFeedback,
	reviewFeedbackRoute,
	handleReviewFeedback,
} from "./routes/feedback.js";
import {
	createScore,
	getScore,
	getScorePresence,
	handleCreateScore,
	handleGetScore,
	handleGetScorePresence,
	listScores,
	handleListScores,
} from "./routes/scores.js";
import {
	approvePolicy,
	createPolicyDraft,
	getEffectivePolicy,
	handleApprovePolicy,
	handleCreatePolicyDraft,
	handleGetEffectivePolicy,
	handleListPolicyHistory,
	handleListRetentionRuns,
	handlePreviewRetention,
	handleRunRetention,
	listRetentionRuns,
	listPolicyHistory,
	previewRetention,
	runRetention,
} from "./routes/governance.js";

export const openapiApp = new OpenAPIHono({
	defaultHook: (result, c) => {
		if (!result.success) {
			if (
				[
					"/v1/auth/login",
					"/v1/auth/setup",
					"/v1/auth/invitations/accept",
					"/v1/auth/password",
				].includes(c.req.path)
			)
				return c.json(
					{ code: "UNAUTHORIZED", message: "Authentication required" },
					401,
				);
			const isAgentIntrospection =
				/^\/v1\/evaluation-runs\/[^/]+\/tasks\/[^/]+\/agent-introspection\/[^/]+$/.test(
					c.req.path,
				);
			const category = isAgentIntrospection
				? agentIntrospectionValidationCategory(result.error.issues)
				: "structural";
			return c.json(
				category === "normalized_size"
					? {
							code: "PAYLOAD_TOO_LARGE",
							message: "Report exceeds the normalized size limit",
						}
					: category === "semantic"
						? {
								code: "CONTRACT_VIOLATION",
								message: "Report violates the Agent Introspection contract",
							}
						: { code: "BAD_REQUEST", message: "Request validation failed" },
				category === "normalized_size"
					? 413
					: category === "semantic"
						? 422
						: 400,
			);
		}
	},
});
openapiApp.openAPIRegistry.registerComponent("securitySchemes", "basicAuth", {
	type: "http",
	scheme: "basic",
});
openapiApp.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
	type: "http",
	scheme: "bearer",
	description:
		"Project-scoped OTLP ingest credential, accepted only for POST /v1/traces, POST /v1/logs, and POST /v1/metrics.",
});
openapiApp.openAPIRegistry.registerComponent(
	"securitySchemes",
	"sessionCookie",
	{
		type: "apiKey",
		in: "cookie",
		name: "glasshouse_session",
		description:
			"HttpOnly opaque local session; never read or store it in JavaScript. Cookie-authenticated mutations also require x-glasshouse-csrf from GET /v1/auth/session.",
	},
);
openapiApp.openAPIRegistry.registerComponent("securitySchemes", "csrfHeader", {
	type: "apiKey",
	in: "header",
	name: "x-glasshouse-csrf",
});
const register = (route: unknown, handler: unknown): void => {
	const definition = route as {
		method: string;
		security?: Array<Record<string, string[]>>;
	};
	const cookieSecurity = ["get", "head", "options"].includes(definition.method)
		? { sessionCookie: [] }
		: { sessionCookie: [], csrfHeader: [] };
	const security =
		definition.security?.length === 0
			? []
			: definition.security?.some((entry) => "sessionCookie" in entry)
				? definition.security
				: [cookieSecurity, { basicAuth: [] }];
	openapiApp.openapi({ ...definition, security } as never, handler as never);
};
for (const [route, handler] of localAccountRoutes) register(route, handler);

openapiApp.use("/v1/prompts/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
openapiApp.use("/v1/prompt-provenance/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
openapiApp.use("/v1/prompt-optimizations/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});

// Health (also mounted at /health by the bare handler in index.ts).
register(healthRoute, handleHealth);

for (const [route, handler] of authRoutes) register(route, handler);
register(ingestLogsRoute, handleIngestLogs);
register(listLogsRoute, handleListLogs);
// Raw OTLP ingestion runs through createApiApp's authentication and Project fences.
openapiApp.openAPIRegistry.registerPath(ingestMetrics);
register(listMetrics, handleListMetrics);
register(otlpIngestRoute, async (c: Context) => {
	try {
		const scope = await resolveTenantProject(
			pgPool(),
			trustedTenant(c),
			c.req.header("x-glasshouse-project-id") ?? undefined,
		);
		return handleOtlpIngest(c.req.raw, scope);
	} catch (cause) {
		if (cause instanceof TenantScopeError)
			return c.json(
				{ code: "NOT_FOUND", message: "Project is not available" },
				404,
			);
		throw cause;
	}
});

register(createExperiment, handleCreateExperiment);
register(listExperiments, handleListExperiments);
register(getExperiment, handleGetExperiment);
register(getExperimentResults, handleGetExperimentResults);
register(getExperimentSummary, handleGetExperimentSummary);
register(getExperimentEvents, handleGetExperimentEvents);
register(cancelExperiment, handleCancelExperiment);

register(createEvaluationRoute, handleCreateEvaluation);
register(listEvaluationsRoute, handleListEvaluations);
register(archiveEvaluationRoute, handleArchiveEvaluation);
register(restoreEvaluationRoute, handleRestoreEvaluation);
register(tombstoneEvaluationRoute, handleTombstoneEvaluation);
register(listEvaluationLegacyLinksRoute, handleListEvaluationLegacyLinks);
register(getEvaluationRoute, handleGetEvaluation);
register(getEvaluationDraftRoute, handleGetEvaluationDraft);
register(putEvaluationDraftRoute, handlePutEvaluationDraft);
register(publishEvaluationDraftRoute, handlePublishEvaluationDraft);
register(listEvaluationVersionsRoute, handleListEvaluationVersions);
register(getEvaluationVersionRoute, handleGetEvaluationVersion);
register(startEvaluationRunRoute, handleStartEvaluationRun);
register(listEvaluationRunsRoute, handleListEvaluationRuns);
register(compareEvaluationRunsRoute, handleCompareEvaluationRuns);
register(getEvaluationRunEvidenceRoute, handleGetEvaluationRunEvidence);
register(getEvaluationRunRoute, handleGetEvaluationRun);
register(cancelEvaluationRunRoute, handleCancelEvaluationRun);
register(retryEvaluationRunRoute, handleRetryEvaluationRun);
register(getEvaluationRunEventsRoute, handleGetEvaluationRunEvents);
register(putAgentIntrospectionRoute, handlePutAgentIntrospection);
register(getAgentIntrospectionRoute, handleGetAgentIntrospection);
for (const [route, handler] of externalEvaluationRoutes)
	register(route, handler);

register(createEvaluationGateApprovalRoute, handleCreateEvaluationGateApproval);
register(listEvaluationGateApprovalsRoute, handleListEvaluationGateApprovals);
register(getEvaluationGateApprovalRoute, handleGetEvaluationGateApproval);
register(
	listEvaluationGateApprovalHistoryRoute,
	handleListEvaluationGateApprovalHistory,
);
register(revokeEvaluationGateApprovalRoute, handleRevokeEvaluationGateApproval);
register(startEvaluationGateRoute, handleStartEvaluationGate);
register(listEvaluationGateRunsRoute, handleListEvaluationGateRuns);
register(getEvaluationGateRunRoute, handleGetEvaluationGateRun);

register(listBenchmarkSuites, handleListBenchmarkSuites);
register(createBenchmarkSuiteRoute, handleCreateBenchmarkSuite);
register(listBenchmarkRunsRoute, handleListBenchmarkRuns);
register(createBenchmarkRunRoute, handleCreateBenchmarkRun);

register(listTraces, handleListTraces);
// Register the more specific /v1/traces/events SSE route BEFORE
// /v1/traces/{id} so a literal "events" segment doesn't fall into the
// `{id}` placeholder (which would fail the 32-hex regex validation).
register(streamTraceEvents, handleStreamTraceEvents);
register(getTrace, handleGetTrace);
register(listObservations, handleListObservations);
register(streamObservationEvents, handleStreamObservationEvents);
register(streamTraceDetailEvents, handleStreamTraceDetailEvents);
register(getSessionUsage, handleSessionUsage);

register(getOrganizationUsageRoute, handleOrganizationUsage);
register(getMe, handleGetMe);
register(listProjects, handleListProjects);
register(createProject, handleCreateProject);
register(setDefaultProject, handleSetDefaultProject);
register(deleteProject, handleDeleteProject);
register(getProjectDeletionStatus, handleGetProjectDeletionStatus);
register(getProject, handleGetProject);
register(updateProject, handleUpdateProject);
register(archiveProject, handleArchiveProject);
register(restoreProject, handleRestoreProject);
register(listProjectAuditEvents, handleGetProjectAuditEvents);
register(listAdminActors, handleListAdminActors);
register(setAdminActorRole, handleSetAdminActorRole);
register(listAdminAuditEvents, handleListAdminAuditEvents);
register(auditLogRoute, handleListAuditEvents);
register(recoverAdmin, handleRecoverAdmin);
register(listOtlpCredentials, handleListOtlpCredentials);
register(createOtlpCredential, handleCreateOtlpCredential);
register(rotateOtlpCredential, handleRotateOtlpCredential);
register(revokeOtlpCredential, handleRevokeOtlpCredential);
register(listPrompts, handleListPrompts);
register(createPrompt, handleCreatePrompt);
register(previewPrompt, handlePreviewPrompt);
register(listPromptVersions, handleListPromptVersions);
register(createPromptVersion, handleCreatePromptVersion);
register(rollbackLatestPromptVersion, handleRollbackLatestPromptVersion);
register(renderPrompt, handleRenderPrompt);
register(deletePrompt, handleDeletePrompt);
register(getPrompt, handleGetPrompt);
register(getPromptProvenance, handleGetPromptProvenance);
register(startOptimization, handleStart);
register(getActiveOptimization, handleGetActive);
register(getLatestOptimization, handleGetLatest);
register(listOptimizationActivities, handleListActivities);
register(optimizationEvents, handleEvents);
register(promoteOptimization, handlePromote);
register(stopOptimization, handleStop);
register(getOptimization, handleGet);

register(listDatasets, handleListDatasets);
register(createDataset, handleCreateDataset);
register(getDatasetBySlug, handleGetDatasetBySlug);
register(patchDatasetBySlug, handlePatchDatasetBySlug);
register(createDatasetDraft, handleCreateDatasetDraft);
register(getDatasetDraft, handleGetDatasetDraft);
register(validateDatasetDraft, handleValidateDatasetDraft);
register(importDatasetDraftItems, handleImportDatasetDraftItems);
register(captureDatasetDraftItem, handleCaptureDatasetDraftItem);
register(reorderDatasetDraftItems, handleReorderDatasetDraftItems);
register(putDatasetDraftItem, handlePutDatasetDraftItem);
register(reviewDatasetDraftItem, handleReviewDatasetDraftItem);
register(listDatasetDraftItemRevisions, handleListDatasetDraftItemRevisions);
register(deleteDatasetDraftItem, handleDeleteDatasetDraftItem);
register(archiveDataset, handleArchiveDataset);
register(restoreDataset, handleRestoreDataset);
register(tombstoneDataset, handleTombstoneDataset);
register(exportDataset, handleExportDataset);
register(discardDatasetDraft, handleDiscardDatasetDraft);
register(publishDatasetDraft, handlePublishDatasetDraft);
register(listDatasetVersions, handleListDatasetVersions);
register(getDatasetVersion, handleGetDatasetVersion);
register(getDataset, handleGetDataset);
register(listDatasetItems, handleListDatasetItems);
register(listPublishedDatasetItems, handleListPublishedDatasetItems);
register(addDatasetItem, handleAddDatasetItem);
register(deleteDatasetItem, handleDeleteDatasetItem);

register(createScore, handleCreateScore);
register(getScorePresence, handleGetScorePresence);
register(getScore, handleGetScore);
register(listScores, handleListScores);

register(createFeedbackRoute, handleCreateFeedback);
register(listFeedbackRoute, handleListFeedback);
register(getOwnFeedbackRoute, handleGetOwnFeedback);
register(promoteFeedbackRoute, handlePromoteFeedback);
register(reviewFeedbackRoute, handleReviewFeedback);

register(getEffectivePolicy, handleGetEffectivePolicy);
register(listPolicyHistory, handleListPolicyHistory);
register(createPolicyDraft, handleCreatePolicyDraft);
register(approvePolicy, handleApprovePolicy);
register(previewRetention, handlePreviewRetention);
register(runRetention, handleRunRetention);
register(listRetentionRuns, handleListRetentionRuns);

openapiApp.doc31("/openapi.json", {
	openapi: "3.1.0",
	info: {
		title: "Glasshouse API",
		version: "0.1.0",
		description: "Agent and LLM evaluation platform.",
	},
	servers: [{ url: "http://localhost:3000", description: "Local dev" }],
});

openapiApp.get(
	"/reference",
	apiReference({
		theme: "default",
		darkMode: true,
		spec: { url: "/openapi.json" },
	}),
);
