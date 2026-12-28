// Read-only example for a synthetic, local E2E Project. Never fetch individual details.
import { Buffer } from "node:buffer";
import process from "node:process";

const [project, run, from, to] = process.argv.slice(2);
const {
	UI_USERNAME,
	UI_PASSWORD,
	E2E_API_BASE = "http://localhost:3000",
} = process.env;
if (
	!project ||
	!run ||
	!from ||
	!to ||
	!UI_USERNAME ||
	!UI_PASSWORD ||
	!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(E2E_API_BASE)
) {
	throw new Error(
		"Expected Project UUID, run ID, UTC from/to, loopback E2E_API_BASE and synthetic UI_USERNAME/UI_PASSWORD",
	);
}
const authorization = `Basic ${Buffer.from(`${UI_USERNAME}:${UI_PASSWORD}`).toString("base64")}`;
const filters = new URLSearchParams({
	project_id: project,
	"filter[resource.bench.run_id]": run,
	"filter[time.from]": from,
	"filter[time.to]": to,
	limit: "50",
});
const summary = { traces: 0, observations: 0, pages: 0 };
for (const path of ["traces", "observations"] as const) {
	const ids = new Set<string>();
	const query = new URLSearchParams(filters);
	for (;;) {
		if (++summary.pages > 100) throw new Error("Narrow the run or time range");
		const response = await fetch(`${E2E_API_BASE}/v1/${path}?${query}`, {
			headers: { authorization },
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) throw new Error(`Discovery failed: ${response.status}`);
		const { items, next_cursor } = await response.json();
		for (const row of items)
			ids.add(JSON.stringify([row.trace_id, row.observation_id]));
		if (!next_cursor) break;
		query.set("cursor", next_cursor);
	}
	summary[path] = ids.size;
}
console.info(JSON.stringify(summary));
