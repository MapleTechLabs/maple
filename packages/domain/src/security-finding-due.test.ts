import { describe, expect, it } from "vitest"
import { DEFAULT_SECURITY_DUE_DAYS } from "./http/security-findings"
import { dueOf, isOverdue } from "./security-finding-due"

const DAY = 24 * 60 * 60 * 1000

describe("dueOf", () => {
	it("adds the policy's days for the severity to the first sighting", () => {
		expect(dueOf({ severity: "critical", firstSeenAt: 0 }, null, DEFAULT_SECURITY_DUE_DAYS)).toEqual({
			at: 7 * DAY,
			source: "policy",
		})
		expect(dueOf({ severity: "low", firstSeenAt: DAY }, null, DEFAULT_SECURITY_DUE_DAYS)).toEqual({
			at: 181 * DAY,
			source: "policy",
		})
	})

	it("follows an edited policy", () => {
		const days = { ...DEFAULT_SECURITY_DUE_DAYS, high: 3 }
		expect(dueOf({ severity: "high", firstSeenAt: 0 }, null, days)?.at).toBe(3 * DAY)
	})

	it("lets a hand-set date win, even without a first sighting or deadline", () => {
		expect(dueOf({ severity: "unknown", firstSeenAt: null }, 42, DEFAULT_SECURITY_DUE_DAYS)).toEqual({
			at: 42,
			source: "manual",
		})
	})

	it("has no policy date without a first sighting or for severities without a deadline", () => {
		expect(dueOf({ severity: "critical", firstSeenAt: null }, null, DEFAULT_SECURITY_DUE_DAYS)).toBeNull()
		expect(
			dueOf({ severity: "informational", firstSeenAt: 0 }, null, DEFAULT_SECURITY_DUE_DAYS),
		).toBeNull()
		expect(dueOf({ severity: "unknown", firstSeenAt: 0 }, null, DEFAULT_SECURITY_DUE_DAYS)).toBeNull()
	})
})

describe("isOverdue", () => {
	const due = { at: 100, source: "policy" } as const

	it("is overdue once an open finding reaches its date", () => {
		expect(isOverdue("open", due, 99)).toBe(false)
		expect(isOverdue("open", due, 100)).toBe(true)
	})

	it("never counts a closed finding or one without a date", () => {
		expect(isOverdue("fixed", due, 500)).toBe(false)
		expect(isOverdue("dismissed", due, 500)).toBe(false)
		expect(isOverdue("open", null, 500)).toBe(false)
	})
})
