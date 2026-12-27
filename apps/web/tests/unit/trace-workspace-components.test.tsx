import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ObservationDetailPanel } from "../../src/components/ObservationDetailPanel";
import { TraceHeader } from "../../src/components/TraceHeader";
import { TraceWorkspace } from "../../src/components/TraceWorkspace";
import type { CanonicalObservation } from "../../src/lib/trace-model";

vi.mock("../../src/components/PromptProvenanceCard", () => ({
	PromptProvenanceCard: () => null,
}));

const TRACE_ID = "a".repeat(32);

function observation(
	overrides: Record<string, unknown> = {},
): CanonicalObservation {
	return {
		observation_id: "root",
		parent_observation_id: null,
		name: "root operation",
		start_time: "2026-07-13 12:00:00.000",
		duration_ms: 100,
		status: "ok",
		type: "span",
		input_text: "input text",
		output_text: "output text",
		metadata: "{}",
		...overrides,
	};
}

describe("TraceHeader", () => {
	it("does not infer a trace end from finished observations or round away zero", () => {
		const props = { traceId: TRACE_ID, observations: [observation()] };
		const trace = { start_time: "2026-07-13 11:59:59.123", status: "error" };
		const { rerender } = render(
			<TraceHeader {...props} trace={{ ...trace, duration_ms: null }} />,
		);
		expect(screen.getByTestId("trace-summary")).toHaveTextContent(
			"Timing unavailable",
		);
		expect(screen.getByTitle("2026-07-13T11:59:59.123Z")).toBeInTheDocument();
		expect(screen.getByTestId("trace-summary-status")).toHaveTextContent(
			"Error",
		);
		rerender(<TraceHeader {...props} trace={{ ...trace, duration_ms: 0 }} />);
		expect(screen.getByText("0 ms")).toBeInTheDocument();
	});

	it("uses the same 2 ns interval for bars, ruler and summary across a millisecond boundary", () => {
		const observations = [
			observation({
				start_time: "2023-11-14T22:13:20.000Z",
				end_time: "2023-11-14T22:13:20.001Z",
				start_time_unix_nano: "1700000000000999999",
				duration_nano: "2",
				duration_ms: 0.000002,
			}),
			observation({
				observation_id: "child",
				parent_observation_id: "root",
				start_time: "2023-11-14T22:13:20.001Z",
				start_time_unix_nano: "1700000000001000000",
				duration_nano: "1",
				duration_ms: 0.000001,
			}),
		];
		render(
			<>
				<TraceHeader traceId={TRACE_ID} observations={observations} />
				<TraceWorkspace
					observations={observations}
					selectedObservationId="root"
					onSelectObservation={vi.fn()}
				/>
			</>,
		);
		expect(screen.getAllByTestId("waterfall-bar")[1]).toHaveStyle({
			left: "50%",
			width: "50%",
		});
		expect(screen.getByTestId("timeline-ruler")).toHaveTextContent(
			"0.000002ms",
		);
		expect(screen.getByTestId("trace-header")).toHaveTextContent("0.000002 ms");
	});
	it("summarizes the trace and exposes raw JSON without exposing the full id visually", () => {
		render(
			<TraceHeader
				traceId={TRACE_ID}
				observations={[
					observation(),
					observation({
						observation_id: "failed",
						name: "failed child",
						parent_observation_id: "root",
						status: "error",
						start_time: "2026-07-13 12:00:00.050",
						duration_ms: 50,
					}),
				]}
				trace={{ source: "test" }}
				onRefresh={vi.fn()}
			/>,
		);

		expect(screen.getByTestId("trace-name")).toHaveTextContent(
			"root operation",
		);
		expect(screen.getByTestId("trace-summary-status")).toHaveTextContent(
			"1 error",
		);
		expect(screen.getByTestId("refresh-trace")).toBeInTheDocument();
		expect(screen.queryByTestId("trace-raw-json")).not.toBeInTheDocument();

		fireEvent.click(screen.getByTestId("open-trace-json"));
		expect(screen.getByTestId("trace-raw-json")).toHaveTextContent(
			'"source": "test"',
		);
	});
});

describe("TraceWorkspace", () => {
	const observations = [
		observation(),
		observation({
			observation_id: "child",
			parent_observation_id: "root",
			name: "matching child",
			start_time: "2026-07-13 12:00:00.025",
			duration_ms: 25,
			type: "tool",
		}),
		observation({
			observation_id: "no-time",
			parent_observation_id: "root",
			name: "untimed child",
			start_time: "invalid",
			duration_ms: null,
		}),
	];

	it("renders public API UTC timestamps without invalid timing warnings", () => {
		render(
			<TraceWorkspace
				observations={[
					observation({
						start_time: "2026-07-13T12:00:00.000Z",
						end_time: "2026-07-13T12:00:00.100Z",
					}),
					observation({
						observation_id: "child",
						parent_observation_id: "root",
						start_time: "2026-07-13T12:00:00.025Z",
						end_time: "2026-07-13T12:00:00.050Z",
						duration_ms: 25,
					}),
				]}
				selectedObservationId="root"
				onSelectObservation={vi.fn()}
			/>,
		);

		expect(screen.getAllByTestId("waterfall-bar")).toHaveLength(2);
		expect(screen.queryByTestId("timing-warning")).not.toBeInTheDocument();
	});

	it("renders hierarchy, selects waterfall bars, and reveals search matches", () => {
		const onSelectObservation = vi.fn();
		render(
			<TraceWorkspace
				observations={observations}
				selectedObservationId="root"
				onSelectObservation={onSelectObservation}
			/>,
		);

		expect(screen.getAllByTestId("span-row")).toHaveLength(3);
		expect(screen.getAllByTestId("waterfall-bar")).toHaveLength(2);
		expect(screen.getByTestId("timing-warning")).toHaveTextContent(
			"Timing unavailable",
		);

		fireEvent.click(screen.getAllByTestId("waterfall-bar")[1]!);
		expect(onSelectObservation).toHaveBeenCalledWith("child");

		fireEvent.change(screen.getByTestId("trace-search"), {
			target: { value: "matching" },
		});
		expect(screen.getByTestId("trace-search-count")).toHaveTextContent(
			"1 match",
		);

		fireEvent.click(screen.getByRole("button", { name: "Tree" }));
		expect(screen.queryByTestId("timeline-ruler")).not.toBeInTheDocument();
		expect(screen.getAllByTestId("span-row")).toHaveLength(3);
	});

	it("collapses descendants while leaving the selected observation controlled by its parent", () => {
		const onSelectObservation = vi.fn();
		render(
			<TraceWorkspace
				observations={observations}
				selectedObservationId="child"
				onSelectObservation={onSelectObservation}
			/>,
		);

		fireEvent.click(
			screen.getByRole("button", { name: "Collapse root operation" }),
		);
		expect(screen.getAllByTestId("span-row")).toHaveLength(1);
	});
});

describe("ObservationDetailPanel", () => {
	it("exposes retained OTLP context, exception events, links and exact times with honest truncation", () => {
		render(
			<ObservationDetailPanel
				traceId={TRACE_ID}
				observation={observation({
					start_time_unix_nano: "1700000000000999999",
					end_time_unix_nano: "1700000000001000001",
					duration_nano: "2",
					duration_ms: 0.000002,
					otlp: {
						schema_version: 1,
						truncated: true,
						resource: {
							attributes: [
								{ key: "service.name", value: { stringValue: "sdk-service" } },
							],
						},
						scope: { name: "official.sdk", version: "1.44" },
						resource_schema_url: "resource-schema",
						scope_schema_url: "scope-schema",
						flags: 769,
						status: { code: 2, message: "synthetic failure" },
						events: [
							{
								name: "exception",
								time_unix_nano: "1700000000001000000",
								attributes: [
									{
										key: "exception.message",
										value: { stringValue: "synthetic exception" },
									},
								],
							},
						],
						links: [{ trace_id: "linked-trace", span_id: "linked-span" }],
					},
				})}
			/>,
		);
		expect(screen.getByTestId("detail-overview")).toHaveTextContent(
			"1700000000000999999",
		);
		expect(screen.getByTestId("detail-overview")).toHaveTextContent("2 ns");
		expect(screen.getByTestId("detail-overview")).toHaveTextContent(
			"official.sdk @ 1.44",
		);
		expect(screen.getByText(/OTLP detail truncated/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("tab", { name: "Events" }));
		expect(screen.getByTestId("detail-events")).toHaveTextContent(
			"1700000000001000000",
		);
		fireEvent.click(screen.getByRole("tab", { name: "Links" }));
		expect(screen.getByTestId("detail-links")).toHaveTextContent(
			"linked-trace",
		);
		fireEvent.click(screen.getByRole("tab", { name: "Context" }));
		expect(screen.getByTestId("detail-context")).toHaveTextContent(
			"synthetic failure",
		);
		expect(screen.getByTestId("detail-context")).toHaveTextContent(
			"scope-schema",
		);
	});
	it("renders persisted kind, service/scope/events/links, input/output, structured attributes, and malformed metadata safely", () => {
		const { rerender } = render(
			<ObservationDetailPanel
				traceId={TRACE_ID}
				observation={observation({
					type: "generation",
					metadata: JSON.stringify({
						resource: { "service.name": "agent" },
						"service.name": "agent",
						scope: { name: "otel.sdk", version: "1.2.3" },
						events: [{ name: "exception", time_unix_nano: "1" }],
						links: [{ trace_id: "linked-trace", span_id: "linked-span" }],
					}),
				})}
			/>,
		);

		expect(screen.getByTestId("detail-overview")).toHaveTextContent(
			"Generation",
		);
		expect(screen.getByTestId("detail-overview")).toHaveTextContent("agent");
		expect(screen.getByTestId("detail-overview")).toHaveTextContent(
			"otel.sdk @ 1.2.3",
		);
		fireEvent.click(screen.getByRole("tab", { name: "Input" }));
		expect(screen.getByTestId("detail-input")).toHaveTextContent("input text");
		fireEvent.click(screen.getByRole("tab", { name: "Resource" }));
		expect(
			screen.getByText("service.name", { selector: "dt" }),
		).toBeInTheDocument();
		fireEvent.click(screen.getByRole("tab", { name: "Events" }));
		expect(screen.getByTestId("detail-events")).toHaveTextContent("exception");
		expect(
			screen.getByRole("button", { name: "Copy Event 1 value" }),
		).toBeInTheDocument();
		fireEvent.click(screen.getByRole("tab", { name: "Links" }));
		expect(screen.getByTestId("detail-links")).toHaveTextContent(
			"linked-trace",
		);
		expect(
			screen.getByRole("button", { name: "Copy Link 1 value" }),
		).toBeInTheDocument();

		rerender(
			<ObservationDetailPanel
				traceId={TRACE_ID}
				observation={observation({ metadata: "not json" })}
			/>,
		);
		fireEvent.click(screen.getByRole("tab", { name: "Metadata" }));
		expect(screen.getByTestId("detail-metadata")).toHaveTextContent(
			"Metadata could not be parsed.",
		);
	});
});
