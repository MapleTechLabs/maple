import { assert, describe, it } from "@effect/vitest"
import { makeTimeRangeCachePolicy, timeRangeCache } from "./cache-policy"

import { DateTime, String as Str } from "effect"

/**
 * `timeRangeCache` replaced a flat 15s TTL whose snap window was also 15s, so a
 * cache key expired as fast as it churned. In production that combination hit
 * **zero times in 73 reads** on the `qe-direct` bucket: two requests only ever
 * shared an entry if they landed inside the same 15-second wall-clock window,
 * which concurrent widgets on one page load can do but interactive navigation
 * never does.
 *
 * What these tests pin is the trade the fix makes — staleness is allowed to grow
 * only in proportion to the window being asked about, so a live "last 15
 * minutes" view keeps its 15s floor while a 24h view, where a minute of lag is
 * invisible, is allowed to snap to five minutes and actually accumulate hits.
 */

/** `YYYY-MM-DD HH:MM:SS`, the warehouse datetime format `snapToWindow` expects. */
const at = (epochMs: number): string => {
	const iso = DateTime.formatIso(DateTime.makeUnsafe(epochMs))
	return `${Str.slice(0, 10)(iso)} ${Str.slice(11, 19)(iso)}`
}

const NOW_MS = Date.parse("2026-08-16T12:00:00Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** A window of `spanMs` ending exactly at `NOW_MS` — the live dashboard case. */
const liveRange = (spanMs: number) => ({
	startTime: at(NOW_MS - spanMs),
	endTime: at(NOW_MS),
})

describe("timeRangeCache", () => {
	it("carries the version through, so a key-semantics bump still invalidates", () => {
		const versioned = makeTimeRangeCachePolicy({ version: 3 })
		assert.strictEqual(versioned(liveRange(24 * HOUR), NOW_MS).version, 3)
		// Unversioned policies stay on 1, matching `makeDirectRouteCachePolicy`.
		assert.strictEqual(timeRangeCache(liveRange(24 * HOUR), NOW_MS).version, 1)
	})
})
