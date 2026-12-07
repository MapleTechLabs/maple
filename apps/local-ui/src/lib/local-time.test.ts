import { describe, expect, it } from "vitest"
import { formatDateTime } from "./local-time"

const utc = { locale: "en-US", timeZone: "UTC" }
const tokyo = { locale: "en-US", timeZone: "Asia/Tokyo" }
const at = "2026-10-01 23:30:05.042"

describe("formatDateTime", () => {
	it("renders the wall clock of the given zone with millis", () => {
		expect(formatDateTime(utc, at)).toBe("Oct 1, 2026 23:30:05.042")
		expect(formatDateTime(tokyo, at)).toBe("Oct 2, 2026 08:30:05.042")
	})

	it("renders a dash for an unparseable time", () => {
		expect(formatDateTime(utc, "not a time")).toBe("-")
	})
})
