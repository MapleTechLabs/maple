import { expect, it } from "vitest"
import { decodeLogKey, encodeLogKey } from "./log-key"

const log = {
	exactTimestamp: "2026-11-16 10:00:00.123000000",
	serviceName: "api",
	traceId: undefined,
	spanId: undefined,
}

it("a log link names one record among those a service wrote in the same millisecond", () => {
	const [first, second] = [
		encodeLogKey({ ...log, recordIdentity: "a" }),
		encodeLogKey({ ...log, recordIdentity: "b" }),
	]
	expect(first).not.toBe(second)
	expect(decodeLogKey(second)).toMatchObject({ serviceName: "api", recordIdentity: "b" })

	// A link shared before the hash was part of it still opens.
	const old = decodeLogKey(encodeLogKey(log))
	expect(old).toMatchObject({ timestamp: log.exactTimestamp, traceId: "" })
	expect(old?.recordIdentity).toBeUndefined()
})
