// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local service detail page, as the Foldkit `page/service-detail/service-detail.scene.test.ts`
// drove it: the reads on entry (the throughput chart after the operations), a quiet service
// offering to widen the range, a profile without spans, and the flame graph opening whole on
// another window but not on a refresh of the same one.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { RememberRange } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { FIXTURE_OPERATIONS, FIXTURE_PROFILE, SERVICE_NAME } from "./detail-data"
import { detailProps } from "./fixtures"
import { LocalServiceDetailPageNoDeps, profileKeyOf } from "./LocalServiceDetailPage"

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

describe("local service detail", () => {
	it("entry asks the overview, operations, golden signals and profile; the throughput chart waits for operations", () =>
		scene(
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
		))

	it("a quiet service offers to widen the range", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("overview", null).loaded("profile", null)
				s.keepPending("operations").keepPending("golden")
				s.expect(Locator.text("No spans from this service in this window")).toExist()
				s.click(HtmlLocator.role("button", { name: "Widen to 30 days" })).expectExact(RememberRange)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					range: "30d",
					hash: `#/services/${SERVICE_NAME}?range=30d`,
				})
				s.resolve(RememberRange, Component.noop)
			}),
		))

	it("a window with profile samples and no spans still shows the profile", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("overview", null).loaded("profile", FIXTURE_PROFILE)
				s.keepPending("operations").keepPending("golden")
				s.expect(Locator.text("No spans from this service in this window")).toExist()
				s.expect(HtmlLocator.role("table", { name: "Top functions" })).toExist()
				assert.strictEqual(argsOf(s, "timeseries"), undefined)
			}),
		))

	it("another range opens the profile whole; a refresh of the same window keeps the view", () => {
		const at = (search: string) => detailProps(search)
		const window = (range: string) => ({
			window: boundsForRange(range, ANCHOR_MS),
			anchorMs: ANCHOR_MS,
			nowMs: TEST_NOW_MS,
		})
		// A refresh re-reads the clock in the same minute: the same window, so the same profile.
		assert.strictEqual(profileKeyOf(at(""), window("1h")), profileKeyOf(at(""), window("1h")))
		assert.notStrictEqual(profileKeyOf(at(""), window("1h")), profileKeyOf(at("range=6h"), window("6h")))
	})
})
