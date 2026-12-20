import { expect, it } from "vitest"
import { resolveWindow } from "./session-window"

it("ignores an end hint earlier than the session start", () => {
	const start = "2026-12-01 10:00:00"
	expect(resolveWindow(start, "2026-12-01 09:57:00")).toEqual({
		startTime: "2026-12-01 09:59:00",
		endTime: "2026-12-01 10:01:00",
	})
})
