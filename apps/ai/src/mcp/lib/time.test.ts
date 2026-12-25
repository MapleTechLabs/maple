import { expect, it } from "@effect/vitest"
import { normalizeArguments } from "./decode-issues"

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)
const normalize = (args: Record<string, unknown>) =>
	normalizeArguments(args, ["start_time", "end_time"], {}, new Map(), NOW)

it("reads an offset on every parameter that names a past time, and on no other", () => {
	const known = ["last_seen_after", "around_time", "previous_start", "ends_at"]
	const sent = { last_seen_after: "-24h", around_time: "now-2h", previous_start: "-7d", ends_at: "-1h" }
	expect(normalizeArguments(sent, known, {}, new Map(), NOW).args).toEqual({
		last_seen_after: "2026-12-20 12:00:00",
		around_time: "2026-12-21 10:00:00",
		previous_start: "2026-12-14 12:00:00",
		ends_at: "-1h",
	})
})

it("reads an offset without its minus sign as back from now, and says so", () => {
	for (const start of ["6h", "6 hours", "6h ago"]) {
		const { args, expanded } = normalize({ start_time: start })
		expect.soft(args).toEqual({ start_time: "2026-12-21 06:00:00" })
		expect.soft(expanded).toEqual([expect.stringContaining("2026-12-21 06:00:00")])
	}
	// The documented form resolves the same way, with nothing to explain.
	expect.soft(normalize({ start_time: "-6h" })).toEqual({
		args: { start_time: "2026-12-21 06:00:00" },
		renamed: [],
		unknown: [],
	})
	// A future offset, a bare number and a date stay as sent.
	for (const start of ["+6h", "6", "2026-12-21 06:00:00"])
		expect.soft(normalize({ start_time: start }).args).toEqual({ start_time: start })
})
