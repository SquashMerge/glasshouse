import { beforeEach, describe, expect, it, vi } from "vitest";

const { authedFetch } = vi.hoisted(() => ({
	authedFetch: vi.fn(),
}));

vi.mock("../../src/lib/auth", () => ({ authedFetch }));

import {
	ApiError,
	getTraceDetail,
	listObservations,
	listTraces,
} from "../../src/lib/api";

it("keeps exact score targets separate from live batches and forwards cancellation", async () => {
	const trace = "1".repeat(32);
	const first = "a".repeat(16);
	const second = "b".repeat(16);
	const project_id = "11111111-1111-4111-8111-111111111111";
	const jump = new AbortController();
	const live = new AbortController();
	authedFetch
		.mockResolvedValueOnce(
			Response.json(
				{ code: "NOT_FOUND", message: "Unavailable" },
				{ status: 404 },
			),
		)
		.mockResolvedValueOnce(Response.json({ trace: {}, observations: [] }));
	await expect(
		getTraceDetail(trace, { project_id, observation_id: first }, jump.signal),
	).rejects.toMatchObject({ name: ApiError.name, status: 404 });
	await getTraceDetail(trace, {
		project_id,
		observation_ids: [first, second],
		signal: live.signal,
	});
	const path = `/v1/traces/${trace}?project_id=${project_id}`;
	expect(authedFetch).toHaveBeenNthCalledWith(
		1,
		`${path}&observation_id=${first}`,
		{ signal: jump.signal },
	);
	expect(authedFetch).toHaveBeenNthCalledWith(
		2,
		`${path}&observation_ids=${first}%2C${second}`,
		{ signal: live.signal },
	);
});

describe("listTraces error contract", () => {
	beforeEach(() => {
		authedFetch.mockReset();
	});

	it("preserves a true HTTP 500 as a typed error with status and category", async () => {
		authedFetch.mockResolvedValue(
			new Response(
				JSON.stringify({
					code: "INTERNAL",
					message: "Query failed; check server logs",
				}),
				{ status: 500, headers: { "content-type": "application/json" } },
			),
		);

		await expect(listTraces({ project_id: "project-1" })).rejects.toMatchObject(
			{
				name: ApiError.name,
				status: 500,
				code: "INTERNAL",
				message: "Query failed; check server logs",
			},
		);
	});

	it("serializes the supported legacy offset for project-scoped list requests", async () => {
		authedFetch
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
			);

		const { signal } = new AbortController();
		await listTraces({
			project_id: "project-1",
			limit: 10,
			offset: 25,
			signal,
		});
		await listObservations({
			signal,
			project_id: "project-1",
			limit: 10,
			offset: 25,
		});

		expect(authedFetch).toHaveBeenNthCalledWith(
			1,
			"/v1/traces?project_id=project-1&limit=10&offset=25",
			{ signal },
		);
		expect(authedFetch).toHaveBeenNthCalledWith(
			2,
			"/v1/observations?project_id=project-1&limit=10&offset=25",
			{ signal },
		);
	});
});
