import { expect, it } from "vitest"
import { dayToMs, dueRelative } from "./derive"

it("a due date counts calendar days, not spans of 24 hours", () => {
	const now = Date.UTC(2026, 11, 23, 15)
	const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour)
	expect(dueRelative(at(23, 20), now)).toBe("Due today")
	expect(dueRelative(at(24, 9), now)).toBe("Due in 1d")
	expect(dueRelative(dayToMs("2026-12-23") ?? 0, now)).toBe("Due today")
	expect(dueRelative(dayToMs("2026-12-26") ?? 0, now)).toBe("Due in 3d")
	expect(dueRelative(at(21, 9), now)).toBe("3d overdue")
})
