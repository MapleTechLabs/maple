// The Local traces list, as the Foldkit `page/traces/traces.scene.test.ts` drove it: the list and
// facets in the minute's window, rows and the Has error filter, presence on an empty list, and
// Load more. The Foldkit cache and superseded-answer tests have no counterpart: queries key reads.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { Navigate } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"

import { LocalTracesMessage, WaitTracesSearch } from "./def"
import { tracesProps } from "./fixtures"
import { LocalTracesPageNoDeps } from "./LocalTracesPage"
import { FIXTURE_FACETS, FIXTURE_PAGE } from "./traces-data"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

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
	it("rows render and Has error filters the hash", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.loaded("list", [Arr.take(FIXTURE_PAGE, 3)]).loaded("facets", FIXTURE_FACETS)
				s.expect(Locator.text("process-order")).toExist()
				s.click(Locator.attr("aria-labelledby", "filter-Has%20error-label")).expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					hash: "#/traces?errors=1",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("the search box keeps its text when the hash catches up with an older search it sent", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("list").keepPending("facets")
				const search = Locator.attr("id", "traces-search")
				s.type(search, "pay").expectExact(WaitTracesSearch)
				s.resolve(WaitTracesSearch, LocalTracesMessage.ElapsedSearchDebounce({ version: 1 }))
				s.resolve(Navigate, Component.noop)
				s.type(search, "paym").expectExact(WaitTracesSearch)
				s.resolve(WaitTracesSearch, LocalTracesMessage.ElapsedSearchDebounce({ version: 2 }))
				s.resolve(Navigate, Component.noop)
				assert.deepStrictEqual(s.pending, [])
				Arr.forEach(["pay", "paym"], (q) => {
					s.props(tracesProps(`q=${q}`))
					s.keepPending("list").keepPending("facets")
					s.subscription(`search|${q}`, LocalTracesMessage.SettledSearch({ q }))
					s.expect(search).toHaveValue("paym")
				})
			}),
		))

	it("the search box follows a search cleared from the hash, and keeps what is being typed", () =>
		scene(
			Effect.gen(function* () {
				const s = yield* opened("q=checkout")
				s.keepPending("list").keepPending("facets")
				const search = Locator.attr("id", "traces-search")
				s.expect(search).toHaveValue("checkout")
				s.props(tracesProps())
				s.keepPending("list").keepPending("facets")
				s.subscription("search|", LocalTracesMessage.SettledSearch({ q: "" }))
				s.expect(search).toHaveValue("")
				s.type(search, "pay").expectExact(WaitTracesSearch)
				s.expect(search).toHaveValue("pay")
				s.resolve(WaitTracesSearch, LocalTracesMessage.ElapsedSearchDebounce({ version: 2 }))
				// Sent, and the hash has not moved yet.
				s.expect(search).toHaveValue("pay")
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					hash: "#/traces?q=pay",
					isReplace: true,
				})
				s.resolve(Navigate, Component.noop)
				// Typed on in that moment, the text stays once the hash catches up.
				s.type(search, "paym").expectExact(WaitTracesSearch)
				s.keepPending(WaitTracesSearch)
				s.props(tracesProps("q=pay"))
				s.keepPending("list").keepPending("facets")
				s.subscription("search|pay", LocalTracesMessage.SettledSearch({ q: "pay" }))
				s.expect(search).toHaveValue("paym")
				// Cleared from outside, the box empties and the typed text is never sent.
				s.props(tracesProps())
				s.keepPending("list").keepPending("facets")
				s.expect(search).toHaveValue("")
				s.subscription("search|", LocalTracesMessage.SettledSearch({ q: "" }))
				s.resolve(WaitTracesSearch, LocalTracesMessage.ElapsedSearchDebounce({ version: 3 }))
				s.expectNone()
				s.expect(search).toHaveValue("")
			}),
		))
})
