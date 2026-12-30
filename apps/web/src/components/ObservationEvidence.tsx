import { useId } from "react";
import { LuChevronDown } from "react-icons/lu";
import { type DetailObservation, getTraceDetail } from "../lib/api";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { tokenFields, useEvidenceRead } from "./UsageEvidence";

export function ObservationEvidence({
	projectId,
	traceId,
	observationId,
}: {
	projectId: string;
	traceId: string;
	observationId: string;
}) {
	const id = useId();
	const evidence = useEvidenceRead(projectId, async (signal) => {
		const page = await getTraceDetail(
			traceId,
			{
				project_id: projectId,
				observation_id: observationId,
			},
			signal,
		);
		const row = page.observations[0];
		if (
			page.trace.project_id !== projectId ||
			page.trace.trace_id !== traceId ||
			page.observations.length !== 1 ||
			row?.project_id !== projectId ||
			row.trace_id !== traceId ||
			row.observation_id !== observationId
		)
			throw new Error();
		return { usage: row.usage, retained_text: row.retained_text };
	});
	return (
		<section
			aria-label="Observation evidence"
			className="mx-4 mt-3 space-y-2 text-xs leading-relaxed [overflow-wrap:anywhere]"
		>
			<div className="flex flex-wrap items-center justify-between gap-1">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="gap-1! px-1!"
					aria-expanded={evidence.started}
					aria-controls={id}
					onClick={evidence.started ? evidence.reset : evidence.read}
				>
					Usage and retained text
					<LuChevronDown
						aria-hidden="true"
						className={cn("size-3", evidence.started && "rotate-180")}
					/>
				</Button>
				{evidence.started && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={evidence.read}
						disabled={evidence.pending}
					>
						{evidence.failed ? "Retry evidence" : "Refresh evidence"}
					</Button>
				)}
			</div>
			<div id={id} hidden={!evidence.started}>
				{evidence.pending && <p role="status">Loading observation evidence…</p>}
				{evidence.failed && (
					<p role="alert" className="text-destructive">
						Could not load evidence for this observation.
					</p>
				)}
				{evidence.data && <ObservationReports {...evidence.data} />}
			</div>
		</section>
	);
}

function ObservationReports({
	usage,
	retained_text,
}: Pick<DetailObservation, "usage" | "retained_text">) {
	return (
		<div className="space-y-3 rounded-md border bg-muted/40 p-3 tabular-nums text-muted-foreground">
			<h3 className="font-semibold text-foreground">
				Tokens on this observation
			</h3>
			{usage?.schema_version === 1 ? (
				<>
					<dl className="divide-y">
						{tokenFields.map(([key, label]) => {
							const fact = usage[key];
							return (
								<div
									className="flex flex-wrap justify-between gap-x-2 py-1"
									key={key}
								>
									<dt>{label}</dt>
									{fact.status === "reported" ? (
										<>
											<dd className="font-mono text-foreground">
												{fact.count}
											</dd>
											<dd className="basis-full font-mono">{fact.source}</dd>
										</>
									) : (
										<dd>{fact.status}</dd>
									)}
								</div>
							);
						})}
					</dl>
					<p>
						Invocation classification: {usage.invocation}. These are reports,
						not billing or proof of execution. Absent can include withheld
						values.
					</p>
				</>
			) : (
				<p>Token reports unknown (legacy or missing evidence).</p>
			)}
			<h3 className="font-semibold text-foreground">
				Retained text · UTF-8 after redaction
			</h3>
			<dl className="space-y-2">
				{(["input", "output"] as const).map((key) => {
					const fact =
						retained_text?.schema_version === 1 && retained_text[key];
					return (
						<div key={key}>
							<dt className="font-medium text-foreground">
								{key === "input" ? "Input" : "Output"}
							</dt>
							{fact ? (
								<dd>
									{fact.clipped
										? "Clipped at ingestion"
										: "Not clipped at ingestion"}{" "}
									· {fact.pre_clip_bytes} bytes before · {fact.retained_bytes}{" "}
									bytes retained
								</dd>
							) : (
								<dd>Ingestion clipping and byte counts unknown.</dd>
							)}
						</div>
					);
				})}
			</dl>
			<p>
				Separate read. A displayed excerpt can be shorter than the retained
				text.
			</p>
		</div>
	);
}
