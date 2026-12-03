// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local traces list, as the Foldkit `page/traces/traces.scene.test.ts` drove it: the list and
// facets in the minute's window, rows and the Has error filter, presence on an empty list, and
// Load more. The Foldkit cache and superseded-answer tests have no counterpart: queries key reads.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { Navigate, RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import { LocalTracesMessage } from "./def"
import { tracesProps } from "./fixtures"
import { LocalTracesPageNoDeps } from "./LocalTracesPage"
import { FIXTURE_FACETS, FIXTURE_PAGE } from "./traces-data"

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

const opened = (search = "") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LocalTracesPageNoDeps, tracesProps(search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		return s
	})

describe("local traces", () => {
	it("entry asks for the list and the facets on the hash's filters in the minute's window", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("range=1h&service=web&errors=1&spanId=x")
				const args = { search: "service=web&errors=1", ...BOUNDS, apiBase: "" }
				assert.deepStrictEqual(argsOf(s, "list"), args)
				assert.deepStrictEqual(argsOf(s, "facets"), args)
				s.keepPending("list").keepPending("facets")
			}),
		))

	it("rows render and Has error filters the hash", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("list", [Arr.take(FIXTURE_PAGE, 3)]).loaded("facets", FIXTURE_FACETS)
				s.expect(Locator.text("process-order")).toExist()
				s.click(Locator.attr("aria-labelledby", "filter-Has error-label")).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					hash: "#/traces?errors=1",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("an empty list asks for signal presence and renders the on-ramp", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("facets")
				s.loaded("list", [[]])
				s.subscription(`traces-empty|${ANCHOR_MS}|`, LocalTracesMessage.SettledEmpty())
				s.expectExact(RequestPresence)
				assert.strictEqual(s.pending[0]?.command.name, RequestPresence.key)
				s.resolve(RequestPresence, Component.noop)
			}),
		))

	it("Load more shows the next page loading, then appends it and ends the list", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("facets")
				s.loaded("list", [FIXTURE_PAGE])
				const loadMore = HtmlLocator.role("button", { name: /Load more/ })
				s.click(loadMore)
				s.expect(loadMore).toHaveAttribute("aria-busy", "true")
				s.loadedMore("list", Arr.take(FIXTURE_PAGE, 2))
				s.expect(Locator.text("27")).toExist()
				assert.isUndefined(s.query(loadMore))
			}),
		))
})
