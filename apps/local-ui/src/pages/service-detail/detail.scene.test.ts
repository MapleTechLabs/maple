import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"

import { toLoadFailure } from "@maple/views/data/load-failure"
import { TEST_NOW_MS } from "../../testing/context"
import { FIXTURE_OPERATIONS, FIXTURE_PROFILE, SERVICE_NAME } from "./detail-data"

const OVERVIEW = {
	stats: {
		serviceName: SERVICE_NAME,
		serviceNamespaces: ["payments"],
		deploymentEnvironments: ["production"],
		spanCount: 12_400,
		errorCount: 124,
		errorRate: 0.01,
		p50LatencyMs: 31,
		p95LatencyMs: 180,
		p99LatencyMs: 920,
		logCount: 0,
	},
	firstSeenMs: null,
}
import { detailProps } from "./fixtures"
import { LocalServiceDetailPageNoDeps } from "./LocalServiceDetailPage"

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
const WINDOW = { serviceName: SERVICE_NAME, ...BOUNDS, apiBase: "" }

/** The page with its window answered and its charts kept loading (no chart mounts). */
const opened = (search = "") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalServiceDetailPageNoDeps, detailProps(search))
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

it("local service detail", async () => {
	// entry asks the overview, operations, golden signals and profile; the throughput chart waits for operations
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			assert.deepStrictEqual(argsOf(s, "overview"), WINDOW)
			assert.deepStrictEqual(argsOf(s, "operations"), WINDOW)
			assert.deepInclude(argsOf(s, "golden"), WINDOW)
			assert.deepStrictEqual(argsOf(s, "profile"), WINDOW)
			assert.strictEqual(argsOf(s, "timeseries"), undefined)
			s.keepPending("overview").keepPending("golden").keepPending("profile")
			s.loaded("operations", FIXTURE_OPERATIONS)
			assert.deepInclude(argsOf(s, "timeseries"), {
				spanNames: ["POST /api/checkout", "GET /api/cart", "charge card"],
			})
			s.keepPending("timeseries")
		}),
	)

	// a window with profile samples and no spans still shows the profile
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("overview", null).loaded("profile", FIXTURE_PROFILE)
			s.keepPending("operations").keepPending("golden")
			s.expect(Locator.text("No spans from this service in this window")).toExist()
			s.expect(HtmlLocator.role("table", { name: "Top functions" })).toExist()
			assert.strictEqual(argsOf(s, "timeseries"), undefined)
		}),
	)

	// a failed timeseries query renders ErrorState instead of an empty chart
	await scene(
		Effect.gen(function* () {
			const s = yield* opened()
			s.loaded("overview", OVERVIEW)
				.loaded("operations", FIXTURE_OPERATIONS)
				.keepPending("golden")
				.keepPending("profile")
			s.loadFailed("timeseries", toLoadFailure(new Error("boom")))
			s.expect(Locator.text("Couldn't load throughput by operation")).toExist()
		}),
	)
})
