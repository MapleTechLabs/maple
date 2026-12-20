import { describe, expect, it } from "vitest"

import { isDigestDue } from "./digest-schedule"

const at = (iso: string) => Date.parse(iso)
const MONDAY = 1

describe("isDigestDue", () => {
	it("follows the local clock across the spring DST change", () => {
		const berlin = { dayOfWeek: MONDAY, sendHour: 9, timezone: "Europe/Berlin" }
		// Sent Monday 23 March at 09:00 CET (08:00 UTC); clocks go forward on Sunday 29 March.
		const sentAt = at("2026-03-23T08:00:00Z")
		expect(isDigestDue(berlin, sentAt, at("2026-03-30T06:45:00Z"))).toBe(false)
		// 09:00 CEST is 07:00 UTC, less than seven days after the last send.
		expect(isDigestDue(berlin, sentAt, at("2026-03-30T07:00:00Z"))).toBe(true)
	})
})
