import { useContext, useId, useState } from "react";
import { LuChevronDown } from "react-icons/lu";
import { getSessionUsage } from "../lib/api";
import { parseClickHouseUtc } from "../lib/trace-timeline";
import { cn } from "../lib/utils";
import { AuthRevalidationContext } from "./AuthGate";
import { useProjectSelection } from "./ProjectProvider";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { UsageSummary, useEvidenceRead } from "./UsageEvidence";

export function SessionUsage() {
	const project = useProjectSelection();
	const suspended =
		useContext(AuthRevalidationContext) || project.isLoading || project.error;
	const projectId = suspended ? null : project.selectedProjectId;
	const [open, setOpen] = useState(false);
	const id = useId();
	return (
		<div className="mb-3 space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<Button
					type="button"
					size="sm"
					variant="outline"
					aria-controls={id}
					aria-expanded={open && !!projectId}
					disabled={!projectId}
					onClick={() => setOpen(!open)}
				>
					Session usage
					<LuChevronDown
						aria-hidden="true"
						className={cn("size-3", open && projectId && "rotate-180")}
					/>
				</Button>
				{!projectId && (
					<span className="text-xs text-muted-foreground">
						Select an active Project to read usage.
					</span>
				)}
			</div>
			<div id={id} hidden={!open || !projectId}>
				{open && projectId && (
					<SessionWindow
						key={projectId}
						projectId={projectId}
						projectName={project.selectedProject?.name ?? projectId}
					/>
				)}
			</div>
		</div>
	);
}

function bound(value: string) {
	if (
		!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z| \d\d:\d\d:\d\d(?:\.\d{1,3})?)$/.test(
			value,
		) ||
		value.slice(0, 4) < "1970" ||
		value.slice(0, 4) > "2299"
	)
		return null;
	return parseClickHouseUtc(value);
}

function failure(status?: number) {
	switch (status) {
		case 413:
			return "Session usage unavailable: read budget exceeded. Narrow the window.";
		case 503:
			return "Session usage temporarily unavailable. Try again shortly.";
		case 504:
			return "Session usage unavailable: read deadline exceeded. Try a shorter window.";
		case 400:
			return "Check the exact session ID and UTC bounds.";
		case 404:
			return "This Project is unavailable. Check your Project selection.";
		default:
			return "Could not load session usage. Try again.";
	}
}

function SessionWindow({
	projectId,
	projectName,
}: {
	projectId: string;
	projectName: string;
}) {
	const id = useId();
	const [fields, setFields] = useState({ session_id: "", from: "", to: "" });
	const from = bound(fields.from);
	const to = bound(fields.to);
	const timeError = "Use a valid UTC time with seconds (1970–2299).";
	const errors = {
		session_id:
			fields.session_id &&
			!/^[a-zA-Z0-9_.:@/+-]{1,128}$/.test(fields.session_id)
				? "Use up to 128 letters (A–Z, a–z), digits or _ . : @ / + - without spaces."
				: "",
		from: fields.from && from === null ? timeError : "",
		to:
			fields.to && to === null
				? timeError
				: from !== null &&
						to !== null &&
						(to < from || to - from > 7 * 86_400_000)
					? "End must be at or after start and no more than 7 days later."
					: "",
	};
	const valid =
		Object.values(fields).every(Boolean) &&
		!Object.values(errors).some(Boolean);
	const result = useEvidenceRead(projectId, async (signal) => {
		const usage = await getSessionUsage(
			{ project_id: projectId, ...fields },
			signal,
		);
		if (
			usage.scope !== "retained_session_window" ||
			usage.schema_version !== 1 ||
			usage.attribution_policy_version !== 1
		)
			throw new Error();
		return usage;
	});

	return (
		<Card
			role="region"
			aria-label="Retained session window"
			className="space-y-4 bg-card! p-4 sm:p-6"
		>
			<div className="space-y-1">
				<h2 className="break-words font-semibold">
					Retained session window · {projectName}
				</h2>
				<p className="text-sm text-muted-foreground" id={`${id}-help`}>
					Only matching observation starts, inclusive UTC, up to 7 days. This is
					not complete upstream usage. Session IDs are case-sensitive. Never
					enter secrets.
				</p>
			</div>
			<form
				aria-label="Session usage"
				className="grid gap-4 lg:grid-cols-3 xl:grid-cols-[repeat(3,minmax(0,1fr))_auto]"
				autoComplete="off"
				onSubmit={(event) => {
					event.preventDefault();
					if (valid) void result.read();
				}}
			>
				{(
					[
						["session_id", "Exact session ID", "batch+A"],
						["from", "From (UTC)", "2026-01-01T00:00:00Z"],
						["to", "To (UTC)", "2026-01-01T01:00:00Z"],
					] as const
				).map(([field, label, example]) => {
					const inputId = `${id}-${field}`;
					return (
						<div className="min-w-0 space-y-2" key={field}>
							<Label className="block" htmlFor={inputId}>
								{label}
							</Label>
							<Input
								id={inputId}
								required
								autoCapitalize="none"
								spellCheck={false}
								placeholder={example}
								className="min-w-0 font-mono text-xs!"
								value={fields[field]}
								aria-invalid={!!errors[field]}
								aria-describedby={
									errors[field] ? `${inputId}-error` : `${id}-help`
								}
								onChange={(event) => {
									result.reset();
									setFields({ ...fields, [field]: event.target.value });
								}}
							/>
							{errors[field] && (
								<p id={`${inputId}-error`} className="text-xs text-destructive">
									{errors[field]}
								</p>
							)}
						</div>
					);
				})}
				<Button
					type="submit"
					variant="secondary"
					className="h-10! self-start xl:mt-[1.375rem]"
					disabled={!valid || result.pending}
				>
					{result.failed
						? "Retry usage"
						: result.data
							? "Refresh usage"
							: "Read usage"}
				</Button>
			</form>
			{result.pending && (
				<p role="status" className="text-sm">
					Loading session usage…
				</p>
			)}
			{result.failed && (
				<p role="alert" className="text-sm text-destructive">
					{failure(result.httpStatus)}
				</p>
			)}
			{result.data && <UsageSummary usage={result.data} />}
		</Card>
	);
}
