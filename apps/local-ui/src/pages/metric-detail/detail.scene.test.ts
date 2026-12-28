import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"

import { TEST_NOW_MS } from "../../testing/context"
import { FIXTURE_HISTOGRAM } from "./detail-data"
import { detailProps } from "./fixtures"
import { LocalMetricDetailPageNoDeps } from "./LocalMetricDetailPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ANCHOR_MS = snapToMinute(TEST_NOW_MS)
const BOUNDS = boundsForRange("1h", ANCHOR_MS)
const ENTRY = FIXTURE_HISTOGRAM
const NAME = ENTRY.metricName

/** The page for `ENTRY`, its window answered and its charts kept loading (no chart mounts). */
const opened = (search = "range=1h&spanId=abc", clockMs = TEST_NOW_MS) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalMetricDetailPageNoDeps, detailProps(NAME, search, { clockMs }))
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

describe("local metric detail", () => {
	it("last seen reads the root's newer clock", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("", TEST_NOW_MS + 20 * 60_000)
				s.loaded("entry", { ...ENTRY, lastSeen: "2026-10-01T12:00:00.000Z" })
				s.keepPending("timeseries").keepPending("breakdown")
				s.expect(Locator.text("20m ago")).toExist()
				assert.isUndefined(s.query(Locator.text("Metric not found")))
			}),
		))

	it("says when the breakdown leaves services out", () => {
		const saysCut = (services: number) =>
			Effect.gen(function* () {
				const s = yield* opened()
				const names = Arr.makeBy(services, (index) => `service-${index}`)
				s.loaded("entry", { ...ENTRY, serviceNames: names })
				s.keepPending("timeseries")
				s.loaded(
					"breakdown",
					Arr.map(Arr.take(names, 20), (name) => ({ name, avgValue: 1, sumValue: 1, count: 1 })),
				)
				return s.query(Locator.text("Only the first 20 services are shown.")) !== undefined
			})
		return scene(
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* Effect.forEach([3, 20, 23], saysCut), [false, false, true])
			}),
		)
	})
})
