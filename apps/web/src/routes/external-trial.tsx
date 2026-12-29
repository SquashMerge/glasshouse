import { Link } from "@tanstack/react-router";
import type { ExternalAttempt, ExternalTrial } from "../lib/api";
import { cn } from "../lib/utils";

const outcomes = {
	measured: "Measured",
	failed: "Failed",
	unavailable: "Unavailable",
	excluded: "Excluded",
};
export function AttemptResult({
	attempt,
	summary = false,
	onNavigate,
}: {
	attempt?: ExternalAttempt;
	summary?: boolean;
	onNavigate?: () => void;
}) {
	const ref = attempt?.trace;
	const trace =
		ref &&
		typeof ref.trace_id === "string" &&
		/^(?!0{32}$)[a-f0-9]{32}$/.test(ref.trace_id) &&
		(ref.observation_id === undefined ||
			(typeof ref.observation_id === "string" &&
				/^(?!0{16}$)[a-f0-9]{16}$/.test(ref.observation_id)))
			? ref
			: null;
	return (
		<>
			<div>
				<p
					className={cn(
						"font-semibold",
						attempt?.outcome === "failed" && "text-destructive",
					)}
				>
					{attempt ? outcomes[attempt.outcome] : "Not reported"}
				</p>
				{summary && attempt && (
					<p className="text-xs text-muted-foreground">
						Attempt {attempt.attempt_index}
					</p>
				)}
			</div>
			{attempt?.scores.length ? (
				<dl className="space-y-1">
					{attempt.scores.map((score) => (
						<div
							key={score.name}
							className="flex flex-wrap justify-between gap-x-3"
						>
							<dt>
								{score.name}{" "}
								<span className="text-xs text-muted-foreground">
									{score.type}
								</span>
							</dt>
							<dd className="font-mono">
								{String(score.value)}
								{score.type === "numeric" && score.unit
									? ` ${score.unit}`
									: null}
							</dd>
						</div>
					))}
				</dl>
			) : (
				<p className="text-muted-foreground">No measurement</p>
			)}
			{trace ? (
				<Link
					className="w-fit rounded-sm text-link underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring"
					to="/observability/traces/$id"
					params={{ id: trace.trace_id }}
					onClick={onNavigate}
					search={trace.observation_id ? { span: trace.observation_id } : {}}
				>
					{onNavigate && trace.observation_id
						? "Open Observation"
						: "Open trace"}
				</Link>
			) : (
				<span className="text-muted-foreground">No trace available</span>
			)}
		</>
	);
}

const row =
	"grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_8rem_minmax(0,1.4fr)_9rem] lg:gap-6";

export function TrialEvidence({ trial }: { trial: ExternalTrial }) {
	const latest = trial.attempts.find(
		(a) => a.attempt_index === trial.latest_attempt_index,
	);
	return (
		<article className="space-y-3 p-4">
			<div className={row}>
				<div>
					<h4 className="font-mono font-semibold">{trial.item_key}</h4>
					<p className="text-muted-foreground">Category: {trial.category}</p>
					<p className="text-muted-foreground">
						Arm: {trial.arm} · Trial {trial.trial_index}
					</p>
				</div>
				<AttemptResult attempt={latest} summary />
			</div>
			{latest && (
				<details>
					<summary className="w-fit cursor-pointer rounded-sm text-link underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring">
						Inspect{" "}
						{trial.attempts.length === 1
							? "attempt"
							: `${trial.attempts.length} attempts`}
						<span className="sr-only">
							{" "}
							for {trial.item_key}, {trial.arm}, trial {trial.trial_index}
						</span>
					</summary>
					<ol className="mt-3 divide-y rounded-lg border bg-muted/60">
						{trial.attempts.map((attempt) => (
							<li key={attempt.id} className={cn(row, "p-3")}>
								<div>
									<p className="font-semibold">
										Attempt {attempt.attempt_index}
										{attempt === latest ? " · Latest" : " · Earlier"}
									</p>
									<p className="text-xs text-muted-foreground">
										Received{" "}
										<time dateTime={attempt.received_at}>
											{attempt.received_at
												.replace("T", " ")
												.replace("Z", " UTC")}
										</time>
									</p>
								</div>
								<AttemptResult attempt={attempt} />
							</li>
						))}
					</ol>
				</details>
			)}
		</article>
	);
}
