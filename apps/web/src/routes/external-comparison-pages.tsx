import { Button } from "../components/ui/button";
import type { ExternalRunSummary } from "../lib/api";
import { cn } from "../lib/utils";

export type RunOption = Pick<
	ExternalRunSummary,
	"state" | "id" | "created_at"
> & {
	manifest: Pick<
		ExternalRunSummary["manifest"],
		"runner" | "model" | "revision" | "arms"
	>;
};
export function createdAt(run: RunOption) {
	const date = new Date(run.created_at);
	return Number.isNaN(date.getTime())
		? null
		: `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}
export function RunOptions({
	available,
}: {
	available: ReadonlyMap<string, RunOption>;
}) {
	return (
		<>
			<option value="">Select a run</option>
			{[...available.values()].map((r) => (
				<option key={r.id} disabled={r.state === "uploading"} value={r.id}>
					{r.manifest.runner} · {r.manifest.model} · {r.manifest.revision} ·{" "}
					{createdAt(r) ?? "Creation time unavailable"} ·{" "}
					{r.state.replace("_", " ")} · {r.id}
				</option>
			))}
		</>
	);
}

export type Trail = { page: number; cursors: string[] };
export const firstPage: Trail = { page: 1, cursors: [] };

// Keep recent back steps even for very large plans. The server accepts only
// forward cursors, so earlier history restarts at the first page.
export function ComparisonPages({
	label,
	trail,
	next,
	loading,
	change,
	className,
}: {
	label: "runs" | "categories" | "items" | "trials";
	trail: Trail;
	next?: string | null;
	loading: boolean;
	change: (trail: Trail) => void;
	className?: string;
}) {
	const { page, cursors } = trail;
	const cropped = page > cursors.length + 1;
	return (
		<nav
			aria-label={`${label} pages`}
			className={cn("flex flex-wrap items-center gap-2", className)}
		>
			<span role="status" className="mr-2 text-muted-foreground">
				{loading ? `Loading ${label}…` : `Page ${page}`}
			</span>
			{cropped && (
				<Button
					type="button"
					variant="outline"
					disabled={loading}
					onClick={() => change(firstPage)}
				>
					First page
				</Button>
			)}
			<Button
				type="button"
				variant="outline"
				disabled={loading || page === 1 || (cropped && cursors.length === 1)}
				onClick={() =>
					change({ page: page - 1, cursors: cursors.slice(0, -1) })
				}
			>
				Previous {label}
			</Button>
			<Button
				type="button"
				variant="outline"
				disabled={loading || !next || cursors.includes(next)}
				onClick={() =>
					next &&
					change({ page: page + 1, cursors: [...cursors, next].slice(-64) })
				}
			>
				Next {label}
			</Button>
		</nav>
	);
}
