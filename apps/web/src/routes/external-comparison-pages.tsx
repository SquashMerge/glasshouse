import { Button } from "../components/ui/button";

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
}: {
	label: "runs" | "categories" | "items" | "trials";
	trail: Trail;
	next?: string | null;
	loading: boolean;
	change: (trail: Trail) => void;
}) {
	const { page, cursors } = trail;
	const cropped = page > cursors.length + 1;
	return (
		<nav
			aria-label={`${label} pages`}
			className="flex flex-wrap items-center gap-2"
		>
			<span role="status" className="mr-2 text-muted-foreground">
				{loading ? `Loading ${label}…` : `Page ${page}`}
			</span>
			{cropped && (
				<Button
					variant="outline"
					disabled={loading}
					onClick={() => change(firstPage)}
				>
					First page
				</Button>
			)}
			<Button
				variant="outline"
				disabled={loading || page === 1 || (cropped && cursors.length === 1)}
				onClick={() =>
					change({ page: page - 1, cursors: cursors.slice(0, -1) })
				}
			>
				Previous {label}
			</Button>
			<Button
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
