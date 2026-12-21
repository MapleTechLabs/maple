import { expect, it } from "vitest"
import { noteStartedTraceId } from "./trace-id"
import { withStartedTraceId } from "./with-started-trace-id"

it("withStartedTraceId", () => {
	// returns the first trace id started during the call
	const { result, traceId } = withStartedTraceId(() => {
		noteStartedTraceId("a".repeat(32))
		noteStartedTraceId("b".repeat(32))
		return 7
	})
	expect.soft(result).toBe(7)
	expect.soft(traceId).toBe("a".repeat(32))

	// closes its slot when the call throws
	expect(() =>
		withStartedTraceId(() => {
			throw new Error("sync failure")
		}),
	).toThrow("sync failure")
	expect(withStartedTraceId(() => undefined).traceId).toBeUndefined()
})
