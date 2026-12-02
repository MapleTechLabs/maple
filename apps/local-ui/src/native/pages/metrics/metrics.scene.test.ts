// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local metrics page, as the Foldkit `page/metrics/metrics.scene.test.ts` drove it: the
// catalog and the summary in the minute's window, one sparkline batch for the listed metrics, a
// search that re-keys the catalog, and presence on an empty grid (a service filter included).
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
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
const WINDOW = { ...BOUNDS, apiBase: "" }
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

describe("local metrics", () => {
	it("entry asks for the catalog and the type summary in the minute's window", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("type=gauge&q=http&service=web")
				assert.deepStrictEqual(argsOf(s, "list"), { type: "gauge", search: "http", ...WINDOW })
				assert.deepStrictEqual(argsOf(s, "summary"), { service: "web", ...WINDOW })
				assert.strictEqual(argsOf(s, "sparklines"), undefined)
				s.keepPending("list").keepPending("summary")
			}),
		))

	it("the listed metrics ask for one sparkline batch, grouped by type", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("summary")
				s.loaded("list", FIXTURE_METRICS_LIST)
				const args = argsOf(s, "sparklines")
				assert.deepStrictEqual(args?.["groups"], [
					["gauge", ["process.memory.usage"]],
					["histogram", ["http.server.duration"]],
					["sum", ["http.server.request.count"]],
				])
				s.keepPending("sparklines")
			}),
		))

	it("a search re-keys the catalog; the service filter never does", () =>
		scene(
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
		))

	it("an empty catalog asks the root for the metrics presence", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("summary")
				s.loaded("list", EMPTY_LIST)
				s.subscription(`metrics-empty|${ANCHOR_MS}|||`, LocalMetricsMessage.SettledEmpty())
				s.expectExact(RequestPresence)
				assert.strictEqual(s.pending[0]?.command.name, RequestPresence.key)
				s.resolve(RequestPresence, Component.noop)
			}),
		))

	it("a service filter that matches nothing asks for the presence without new SQL", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("summary")
				s.loaded("list", FIXTURE_METRICS_LIST).keepPending("sparklines")
				const listArgs = argsOf(s, "list")
				s.props(metricsProps("service=nope"))
				assert.deepStrictEqual(argsOf(s, "list"), listArgs)
				// Only the summary follows the service.
				assert.deepInclude(argsOf(s, "summary"), { service: "nope" })
				s.keepPending("summary")
				s.subscription(`metrics-empty|${ANCHOR_MS}|||nope`, LocalMetricsMessage.SettledEmpty())
				s.expectExact(RequestPresence)
				s.resolve(RequestPresence, Component.noop)
			}),
		))
})
