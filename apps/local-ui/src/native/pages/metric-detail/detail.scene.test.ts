// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local metric detail page, as the Foldkit `page/metric-detail/metric-detail.scene.test.ts`
// drove it: the entry, then its series and breakdown at one bucket width, nothing more for a
// missing metric, Back to the list without detail params, and last seen on the root's clock.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { GoBack } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { FIXTURE_HISTOGRAM } from "./detail-data"
import { detailProps } from "./fixtures"
import { LocalMetricDetailPageNoDeps } from "./LocalMetricDetailPage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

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
	it("entry asks for the metric's catalog entry, then its series and breakdown at one bucket width", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				assert.deepStrictEqual(argsOf(s, "entry"), { metricName: NAME, ...BOUNDS, apiBase: "" })
				assert.strictEqual(argsOf(s, "timeseries"), undefined)
				s.loaded("entry", ENTRY)
				const bucket = argsOf(s, "timeseries")?.["bucketSeconds"]
				assert.isAbove(Number(bucket), 0)
				assert.strictEqual(argsOf(s, "breakdown")?.["bucketSeconds"], bucket)
				s.keepPending("timeseries").keepPending("breakdown")
			}),
		))

	it("a missing metric asks for nothing more", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("entry", null)
				assert.strictEqual(argsOf(s, "timeseries"), undefined)
				assert.strictEqual(argsOf(s, "breakdown"), undefined)
				s.expect(Locator.text("Metric not found")).toExist()
			}),
		))

	it("back without in-app history opens the list, filters kept, detail params dropped", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("entry")
				s.click(HtmlLocator.role("button", { name: "Metrics" })).expectExact(GoBack)
				assert.deepStrictEqual(s.pending[0]?.command.args, { fallbackHash: "#/metrics?range=1h" })
				s.resolve(GoBack, Component.noop)
			}),
		))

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
})
