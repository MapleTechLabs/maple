// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as AsyncData from "@maple/views/data/async-data"
import { describe, expect, test } from "vitest"
import { hasConnectArrived, initialConnect } from "./model"

describe("connect step arrival", () => {
	const connected = { ...initialConnect, connected: { cloudflare: true } }

	test("a connected provider counts while it is picked", () => {
		expect(hasConnectArrived(connected, AsyncData.Idle(), ["cloudflare"])).toBe(true)
	})

	test("a provider unpicked on the stack step no longer opens the step", () => {
		expect(hasConnectArrived(connected, AsyncData.Idle(), [])).toBe(false)
		expect(hasConnectArrived(connected, AsyncData.Idle(), ["aws"])).toBe(false)
	})
})
