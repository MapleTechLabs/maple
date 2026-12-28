import { expect, it } from "vitest"
import { failureStatus } from "./tool-error-display"

const HOUR = 3_600_000
const NOW = 100 * HOUR
const group = { lastSeen: NOW - 5 * HOUR, callsSince: 300, failures: 20, calls: 1_000, nowMs: NOW }

it("says a group stopped only where the window's calls are known", () => {
	expect(failureStatus(group)).toEqual({ kind: "stopped", since: group.lastSeen, callsSince: 300 })
	// One failure in a thousand calls can stay away for 300 of them by chance.
	expect(failureStatus({ ...group, failures: 1 }).kind).toBe("ongoing")
	// Failing only counts failures alone: neither "stopped" nor "still happening" can be said.
	expect(failureStatus({ ...group, calls: 0 })).toEqual({
		kind: "unknown",
		lastSeen: group.lastSeen,
		callsSince: 300,
	})
	expect(failureStatus({ ...group, calls: 0, callsSince: 0 }).kind).toBe("quiet")
	expect(failureStatus({ ...group, calls: 0, lastSeen: NOW }).kind).toBe("ongoing")
})
