// The Local metrics page, as the Foldkit `page/metrics/metrics.scene.test.ts` drove it: the
// catalog and the summary in the minute's window, one sparkline batch for the listed metrics, a
// search that re-keys the catalog, and presence on an empty grid (a service filter included).
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { LocalMetricsMessage } from "./def"
import { metricsProps } from "./fixtures"
import { LocalMetricsPageNoDeps } from "./LocalMetricsPage"
import { FIXTURE_METRICS_LIST } from "./metrics-data"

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

const EMPTY_LIST = { entries: [], serviceFacets: [] }

/** The page at `#/metrics?<search>`, its sections read, its window answered. */
const opened = (search = "") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalMetricsPageNoDeps, metricsProps(search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		// The charts stay pending: the grid draws its skeleton, so no chart mounts.
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

it("local metrics", async () => {
	// a search re-keys the catalog; the service filter never does
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.keepPending("summary")
			s.loaded("list", FIXTURE_METRICS_LIST).keepPending("sparklines")
			s.props(metricsProps("q=memory"))
			assert.deepInclude(argsOf(s, "list"), { search: "memory" })
			s.props(metricsProps("q=memory&service=checkout"))
			assert.deepInclude(argsOf(s, "list"), { search: "memory", type: null })
			s.keepPending("list").keepPending("summary")
		}),
	)

	// the datapoint total follows the type filter, then the search
	await scene(
		Effect.gen(function* () {
			const s = yield* opened("type=gauge")
			s.loaded("list", FIXTURE_METRICS_LIST).keepPending("sparklines")
			s.loaded("summary", [
				{ metricType: "gauge", metricCount: 1, dataPointCount: 700 },
				{ metricType: "sum", metricCount: 4, dataPointCount: 88 },
			])
			s.expect(Locator.text("700")).toExist()
			s.props(metricsProps("q=http"))
			s.loaded("list", FIXTURE_METRICS_LIST)
			s.expect(Locator.text("241")).toExist()
		}),
	)

	// an empty catalog asks the root for the metrics presence
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.keepPending("summary")
			s.loaded("list", EMPTY_LIST)
			s.subscription(`metrics-empty|${ANCHOR_MS}|||`, LocalMetricsMessage.SettledEmpty())
			s.expectExact(RequestPresence)
			assert.strictEqual(s.pending[0]?.command.name, RequestPresence.key)
			s.resolve(RequestPresence, Component.noop)
		}),
	)

	// clearing the filters clears the search box with them
	await scene(
		Effect.gen(function* () {
			const s = yield* opened("q=checkout")
			s.keepPending("list").keepPending("summary")
			s.expect(Locator.attr("id", "metrics-search")).toHaveValue("checkout")
			s.props(metricsProps())
			s.keepPending("list")
			s.expect(Locator.attr("id", "metrics-search")).toHaveValue("")
		}),
	)
})
