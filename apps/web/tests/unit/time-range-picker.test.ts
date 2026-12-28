import { describe, expect, it } from "vitest";
import {
	isTimeRangeValid,
	timeRangeError,
	toApiParams,
} from "../../src/components/TimeRangePicker";

describe("TimeRangePicker custom ranges", () => {
	it("preserves local milliseconds on pinned trace windows without changing the shared default", () => {
		const range = {
			kind: "custom" as const,
			from: "2026-07-10T10:02:01.123",
			to: "2026-07-10T10:02:01.987",
		};
		expect(toApiParams(range, "milliseconds")).toEqual({
			time_from: new Date(2026, 6, 10, 10, 2, 1, 123).toISOString(),
			time_to: new Date(2026, 6, 10, 10, 2, 1, 987).toISOString(),
		});
		expect(toApiParams(range).time_to).toMatch(/ \d{2}:\d{2}:01$/);
	});

	it("does not create a partial query for an incomplete custom range", () => {
		const range = { kind: "custom" as const, from: "2026-01-01T10:00", to: "" };
		expect(timeRangeError(range)).toBe("Enter both a start and end time.");
		expect(isTimeRangeValid(range)).toBe(false);
		expect(toApiParams(range)).toEqual({});
	});

	it("rejects a custom range whose start is after its end", () => {
		const range = {
			kind: "custom" as const,
			from: "2026-01-02T10:00",
			to: "2026-01-01T10:00",
		};
		expect(timeRangeError(range)).toBe(
			"The start time must be before the end time.",
		);
		expect(isTimeRangeValid(range)).toBe(false);
	});

	it("converts a complete ordered custom range to API parameters", () => {
		const range = {
			kind: "custom" as const,
			from: "2026-01-01T10:00",
			to: "2026-01-01T11:00",
		};
		expect(isTimeRangeValid(range)).toBe(true);
		expect(toApiParams(range)).toEqual({
			time_from: expect.stringMatching(/^2026-01-01 \d{2}:00:00$/),
			time_to: expect.stringMatching(/^2026-01-01 \d{2}:00:00$/),
		});
	});
});
