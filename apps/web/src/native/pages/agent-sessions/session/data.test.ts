import { describe, expect, it } from "vitest"
import { MIN_PAGE_SIZE, PAGE_SIZE } from "../../../queries/agent-session"
import { afterFailed, afterLanded, retried, startedDrain } from "./data"

const cursor = (spanId: string) => ({ timestamp: "2026-11-20 10:00:00", spanId })

describe("the background drain", () => {
	it("starts only for a session that did not fit its first page", () => {
		expect(startedDrain("k", null)).toMatchObject({ requests: [], status: "complete" })
		expect(startedDrain("k", cursor("a")).requests).toEqual([
			{ scope: "ai", after: cursor("a"), limit: PAGE_SIZE, attempt: 0 },
		])
	})

	it("reads every agent page, then the app's from the first page's cursor, then completes", () => {
		const agent = afterLanded(startedDrain("k", cursor("first")), cursor("b"))
		expect(agent.requests.at(-1)).toMatchObject({ scope: "ai", after: cursor("b") })
		const app = afterLanded(agent, null)
		expect(app.requests.at(-1)).toMatchObject({ scope: "app", after: cursor("first") })
		expect(afterLanded(app, null).status).toBe("complete")
	})

	it("halves a too-large page down to the floor, then fails", () => {
		const halved = afterFailed(startedDrain("k", cursor("a")), true)
		expect(halved.requests).toHaveLength(1)
		expect(halved.requests[0]?.limit).toBe(PAGE_SIZE / 2)
		const floor = { ...halved, requests: [{ ...halved.requests[0]!, limit: MIN_PAGE_SIZE }] }
		expect(afterFailed(floor, true).status).toBe("failed")
		expect(afterFailed(startedDrain("k", cursor("a")), false).status).toBe("failed")
	})

	it("Try again reads the failed page afresh", () => {
		const failed = afterFailed(startedDrain("k", cursor("a")), false)
		const again = retried(failed)
		expect(again.status).toBe("loading")
		expect(again.requests[0]?.attempt).toBe(1)
	})
})
