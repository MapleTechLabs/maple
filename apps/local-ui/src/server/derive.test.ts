import { Option } from "effect"
import { describe, expect, test } from "vitest"

import { connectionOf, nextProbeDelayMs, nextServerState } from "./derive"
import { ProbeOutcome } from "./state"

const NOW = 1_800_000_000_000

describe("server status", () => {
	test("one refusal rechecks quickly and still reads as connecting; two is down", () => {
		const first = nextServerState(Option.none(), ProbeOutcome.Refused(), NOW)
		expect(nextProbeDelayMs(first)).toBe(1_000)
		expect(connectionOf(Option.some(first)).status).toBe("connecting")
		const second = nextServerState(Option.some(first), ProbeOutcome.Refused(), NOW + 1_000)
		expect(connectionOf(Option.some(second)).status).toBe("disconnected")
		expect(nextProbeDelayMs(second)).toBe(5_000)
	})
})
