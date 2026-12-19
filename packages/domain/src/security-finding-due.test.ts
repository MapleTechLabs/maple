import { describe, expect, it } from "vitest"
import { DEFAULT_SECURITY_DUE_DAYS } from "./http/security-findings"
import { dueOf, isOverdue } from "./security-finding-due"

const DAY = 24 * 60 * 60 * 1000

it("dueOf", () => {
	// adds the policy's days for the severity to the first sighting
	expect.soft(dueOf({ severity: "critical", firstSeenAt: 0 }, null, DEFAULT_SECURITY_DUE_DAYS)).toEqual({
		at: 7 * DAY,
		source: "policy",
	})
	expect.soft(dueOf({ severity: "low", firstSeenAt: DAY }, null, DEFAULT_SECURITY_DUE_DAYS)).toEqual({
		at: 181 * DAY,
		source: "policy",
	})

	// follows an edited policy
	const days = { ...DEFAULT_SECURITY_DUE_DAYS, high: 3 }
	expect.soft(dueOf({ severity: "high", firstSeenAt: 0 }, null, days)?.at).toBe(3 * DAY)

	// lets a hand-set date win, even without a first sighting or deadline
	expect.soft(dueOf({ severity: "unknown", firstSeenAt: null }, 42, DEFAULT_SECURITY_DUE_DAYS)).toEqual({
		at: 42,
		source: "manual",
	})

	// has no policy date without a first sighting or for severities without a deadline
	expect
		.soft(dueOf({ severity: "critical", firstSeenAt: null }, null, DEFAULT_SECURITY_DUE_DAYS))
		.toBeNull()
	expect
		.soft(dueOf({ severity: "informational", firstSeenAt: 0 }, null, DEFAULT_SECURITY_DUE_DAYS))
		.toBeNull()
	expect.soft(dueOf({ severity: "unknown", firstSeenAt: 0 }, null, DEFAULT_SECURITY_DUE_DAYS)).toBeNull()
})

describe("isOverdue", () => {
	const due = { at: 100, source: "policy" } as const

	it("is overdue once an open finding reaches its date and never counts a closed finding or one without a date", () => {
		expect.soft(isOverdue("open", due, 99)).toBe(false)
		expect.soft(isOverdue("open", due, 100)).toBe(true)

		expect.soft(isOverdue("fixed", due, 500)).toBe(false)
		expect.soft(isOverdue("dismissed", due, 500)).toBe(false)
		expect.soft(isOverdue("open", null, 500)).toBe(false)
	})
})
