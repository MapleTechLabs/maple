import { afterEach, describe, expect, it } from "vitest"
import { markReported, notifyErrorRecorded, onErrorRecorded, resetPageForTests, wasReported } from "./page"
import { claimPageSignal, pageSignalLeasesForTests } from "./page-signal"

afterEach(() => resetPageForTests())

const LINK = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1 }

describe("page coordination", () => {
	it("records an error object once across SDK copies", () => {
		const error = new Error("x")
		expect(wasReported(error)).toBe(false)
		markReported(error)
		expect(wasReported(error)).toBe(true)
		expect(wasReported("a string")).toBe(false)
	})

	it("tells every listener about a recorded error, and survives a throwing one", () => {
		const seen: string[] = []
		const stopBroken = onErrorRecorded(() => {
			throw new Error("listener bug")
		})
		const stop = onErrorRecorded((link) => seen.push(link.spanId))
		notifyErrorRecorded(LINK)
		stop()
		stopBroken()
		notifyErrorRecorded(LINK)
		expect(seen).toEqual([LINK.spanId])
	})

	it("leases each collector to one bundled copy until its last instance releases it", () => {
		const first = claimPageSignal("webVitals")
		const second = claimPageSignal("webVitals")
		expect(first).toBeDefined()
		expect(second).toBeDefined()
		first?.()
		first?.()
		expect(pageSignalLeasesForTests("webVitals")).toBe(1)
		second?.()
		expect(pageSignalLeasesForTests("webVitals")).toBe(0)
		expect(claimPageSignal("webVitals")).toBeDefined()
	})
})
