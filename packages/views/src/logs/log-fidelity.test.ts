import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { droppedAttributesLabel, logEventName, observedDelay } from "./log-fidelity"

const at = (exactTimestamp: string, observedTimestamp?: string) => ({
	timestamp: "",
	exactTimestamp,
	observedTimestamp,
})

describe("logEventName", () => {
	it("reads the column, and the attribute on a list row that has no column", () => {
		expect(logEventName({ eventName: "checkout.completed", logAttributes: {} })).toBe(
			"checkout.completed",
		)
		expect(logEventName({ logAttributes: { "event.name": "cart.updated" } })).toBe("cart.updated")
		expect(logEventName({ eventName: "", logAttributes: {} })).toBe("")
		expect(logEventName({ logAttributes: {} })).toBe("")
	})
})

describe("observedDelay", () => {
	it("is how long after the event the pipeline first saw the record", () => {
		const delay = observedDelay(at("2026-12-17 10:00:00.250000000", "2026-12-17 10:00:01.450000000"))
		expect(Option.map(delay, (found) => found.delayMs)).toEqual(Option.some(1200))
		expect(Option.map(delay, (found) => found.label)).toEqual(Option.some("observed 1.20s later"))
	})

	it("measures against the row's time where it carries no exact one", () => {
		const delay = observedDelay({
			timestamp: "2026-12-17T10:00:00.250Z",
			exactTimestamp: "",
			observedTimestamp: "2026-12-17 10:00:01.450000000",
		})
		expect(Option.map(delay, (found) => found.delayMs)).toEqual(Option.some(1200))
	})

	it("keeps a gap below a millisecond", () => {
		expect(
			Option.map(
				observedDelay(at("2026-12-17 10:00:00.000000000", "2026-12-17 10:00:00.000250000")),
				(found) => found.label,
			),
		).toEqual(Option.some("observed 250μs later"))
	})

	it("says earlier where the record was seen before its own time: the clocks disagree", () => {
		expect(
			Option.map(
				observedDelay(at("2026-12-17 10:00:00.500000000", "2026-12-17 10:00:00.460000000")),
				(found) => found.label,
			),
		).toEqual(Option.some("observed 40.0ms earlier"))
	})

	it("is none where both times are equal, and where the observed time is unknown", () => {
		expect(observedDelay(at("2026-12-17 10:00:00.250000000", "2026-12-17 10:00:00.250000000"))).toEqual(
			Option.none(),
		)
		expect(observedDelay(at("2026-12-17 10:00:00.250000000"))).toEqual(Option.none())
		expect(observedDelay(at("2026-12-17 10:00:00.250000000", "not a time"))).toEqual(Option.none())
	})
})

describe("droppedAttributesLabel", () => {
	it("counts what the SDK left off, and says nothing for 0 or an unknown count", () => {
		expect(droppedAttributesLabel({ droppedAttributesCount: 3 })).toEqual(
			Option.some("3 attributes dropped"),
		)
		expect(droppedAttributesLabel({ droppedAttributesCount: 1 })).toEqual(
			Option.some("1 attribute dropped"),
		)
		expect(droppedAttributesLabel({ droppedAttributesCount: 0 })).toEqual(Option.none())
		expect(droppedAttributesLabel({})).toEqual(Option.none())
	})
})
