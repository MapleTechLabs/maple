// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { resultFor } from "./Parts"

const forServer = (service: string) => (value: { service: string }) => value.service === service

describe("resultFor", () => {
	it("reads another server's retained answer as loading", () => {
		const retained = AsyncResult.success({ service: "maple-ai" }, { waiting: true })
		expect(AsyncResult.isInitial(resultFor(retained, forServer("maple-api")))).toBe(true)
	})

	it("keeps this server's answer while a filter change refreshes it", () => {
		const retained = AsyncResult.success({ service: "maple-ai" }, { waiting: true })
		expect(resultFor(retained, forServer("maple-ai"))).toBe(retained)
	})

	it("leaves a failure as it is", () => {
		const failed = AsyncResult.fail("boom")
		expect(resultFor(failed, forServer("maple-ai"))).toBe(failed)
	})
})
