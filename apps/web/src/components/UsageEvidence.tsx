import { useLayoutEffect, useRef, useState } from "react";
import { ApiError, type TokenField, type UsageCoverage } from "../lib/api";

export const tokenFields = [
	["input_tokens", "Input"],
	["output_tokens", "Output"],
	["cache_read_input_tokens", "Cache read"],
	["cache_write_input_tokens", "Cache write"],
	["reasoning_tokens", "Reasoning"],
	["total_tokens", "Reported total"],
] as const satisfies readonly [TokenField, string][];

type ReadState<T> =
	| { status: "idle" | "pending" }
	| { status: "failed"; httpStatus?: number }
	| { status: "ready"; data: T };

// Explicit reads stay local: no focus refetch, query-cache retention or SSE merge.
export function useEvidenceRead<T>(
	scope: string | null | undefined,
	load: (signal: AbortSignal) => Promise<T>,
) {
	const [state, setState] = useState<ReadState<T>>({ status: "idle" });
	const request = useRef<AbortController | null>(null);
	useLayoutEffect(() => {
		setState({ status: "idle" });
		return () => request.current?.abort();
	}, [scope]);

	function reset() {
		request.current?.abort();
		setState({ status: "idle" });
	}

	async function read() {
		if (!scope || state.status === "pending") return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setState({ status: "pending" });
		try {
			const data = await load(controller.signal);
			if (!controller.signal.aborted) setState({ status: "ready", data });
		} catch (error) {
			if (!controller.signal.aborted)
				setState({
					status: "failed",
					httpStatus: error instanceof ApiError ? error.status : undefined,
				});
		}
	}

	return {
		read,
		reset,
		started: state.status !== "idle",
		pending: state.status === "pending",
		failed: state.status === "failed",
		httpStatus: state.status === "failed" ? state.httpStatus : undefined,
		data: state.status === "ready" ? state.data : undefined,
	};
}

export function UsageSummary({
	usage,
}: {
	usage: UsageCoverage & { read_started_at: string };
}) {
	return (
		<div className="space-y-3 text-xs leading-relaxed text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
			<p role="status">
				<strong className="text-foreground">
					{usage.contributing === 0 ? "No measurement · " : ""}
					{usage.contributing} of {usage.observations} observations contributed.
				</strong>{" "}
				{usage.eligible} eligible · {usage.ambiguous} withheld for ambiguous
				relationships · {usage.excluded} excluded · {usage.unproven} unproven ·{" "}
				{usage.unknown} unknown
			</p>
			<dl className="grid gap-px overflow-hidden rounded-md border bg-border sm:grid-cols-3 2xl:grid-cols-6">
				{tokenFields.map(([key, label]) => {
					const field = usage[key];
					return (
						<div
							className="flex flex-wrap items-baseline justify-between gap-x-2 bg-muted px-3 py-2 sm:block"
							key={key}
						>
							<dt>{label}</dt>
							<dd className="font-mono text-sm text-foreground">
								{field.reported_sum ?? "No report"}
							</dd>
							<dd className="basis-full">
								{field.contributing} of {field.eligible} eligible
							</dd>
						</div>
					);
				})}
			</dl>
			<p>
				Reported tokens may be partial. Fields can overlap; the total is
				reported separately. Not billing or proof of execution.
			</p>
			<details>
				<summary className="cursor-pointer font-medium text-foreground focus-visible:outline-ring">
					Report coverage
				</summary>
				<dl className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
					{tokenFields.map(([key, label]) => {
						const field = usage[key];
						return (
							<div key={key}>
								<dt className="font-medium">{label} tokens</dt>
								<dd>
									{field.absent} absent · {field.invalid} invalid ·{" "}
									{field.duplicate} duplicate · {field.conflict} conflict ·{" "}
									{field.ambiguous} withheld
								</dd>
							</div>
						);
					})}
				</dl>
			</details>
			<p>Read started {usage.read_started_at} · Not live</p>
		</div>
	);
}
