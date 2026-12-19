import { Schema } from "effect"
import { expect, it } from "vitest"
import { ListHostsRequest } from "./query-engine"

const decode = Schema.decodeUnknownExit(ListHostsRequest)
const window = { startTime: "2026-11-03 10:00:00", endTime: "2026-11-03 11:00:00" }

it("list request paging", () => {
	// accepts a whole, non-negative offset
	expect.soft(decode({ ...window, offset: 0 })._tag).toBe("Success")
	expect.soft(decode({ ...window, offset: 50 })._tag).toBe("Success")

	// rejects an offset the query builder would refuse at compile time
	expect.soft(decode({ ...window, offset: -1 })._tag).toBe("Failure")
	expect.soft(decode({ ...window, offset: 1.5 })._tag).toBe("Failure")
})
