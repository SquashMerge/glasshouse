import { z } from "@hono/zod-openapi";
import { label, uuid } from "./external-evaluation-runs.js";

const version = z.literal("revision-status.v1");
const selector = z
	.object({ suite: label, scenario: label, arm: label, build: label })
	.strict()
	.openapi("ExternalRevisionSelector");
export const revisionStatusQuery = z
	.object({ version, ...selector.shape })
	.strict()
	.openapi("ExternalRevisionStatusQuery");
export type RevisionStatusQuery = z.infer<typeof revisionStatusQuery>;

const common = {
	version,
	project_id: uuid,
	source: z.literal("client_reported"),
	selector,
};
const stamp = z.iso.datetime({ precision: 3 });
const run = { run_id: uuid, created_at: stamp, arm_planned: z.boolean() };
export const externalRevisionStatus = z
	.discriminatedUnion("status", [
		z
			.object({ ...common, status: z.literal("no_match"), run: z.null() })
			.strict()
			.openapi("ExternalRevisionNoMatch"),
		z
			.object({
				...common,
				status: z.literal("uploading"),
				run: z
					.object({ ...run, sealed_at: z.null() })
					.strict()
					.openapi("ExternalRevisionUploadingRun"),
			})
			.strict()
			.openapi("ExternalRevisionUploading"),
		z
			.object({
				...common,
				status: z.enum(["sealed_partial", "sealed_complete"]),
				run: z
					.object({ ...run, sealed_at: stamp })
					.strict()
					.openapi("ExternalRevisionSealedRun"),
			})
			.strict()
			.openapi("ExternalRevisionSealed"),
	])
	.openapi("ExternalRevisionStatus");
export type ExternalRevisionStatus = z.infer<typeof externalRevisionStatus>;

export const revisionIndeterminate = z
	.object({ status: z.literal("indeterminate"), retryable: z.literal(true) })
	.strict()
	.openapi("ExternalRevisionIndeterminate");
