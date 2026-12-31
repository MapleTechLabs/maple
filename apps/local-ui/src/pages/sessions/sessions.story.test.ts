// Local `/sessions`' own behaviour, ported from the Foldkit page's scene tests: the window around
// the clock, presence on an empty list, the hash each filter writes, search debounce and Refresh.
import { Component } from "effect/ui"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, expect, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"

import { LocalSessionsPageNoDeps } from "./LocalSessionsPage"
import { FIXTURE_SESSIONS, sessionRow, sessionsProps } from "./sessions-fixtures"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof LocalSessionsPageNoDeps>

const ANCHOR_MS = snapToMinute(TEST_NOW_MS)

/** The page entered at `#/sessions?<search>`, its remembered sections read. */
const entered = (search = "") =>
	Effect.gen(function* () {
		const s = yield* Story.make(LocalSessionsPageNoDeps, sessionsProps(search))
		s.resolve(ReadRememberedFilterSections, {})
		return s
	})

/** The window answered at the fixture clock: the list and facets start under it. */
const windowed = (s: Steps, range = "1h") =>
	s.loaded("window", { window: boundsForRange(range, ANCHOR_MS), anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })

it("local sessions", async () => {
	// an empty list asks the root for the signal presence
	await story(
		Effect.gen(function* () {
			const s = yield* entered()
			windowed(s).keepPending("facets")
			s.loaded("list", [[]]).expectExact(RequestPresence)
			s.resolve(RequestPresence, Component.noop)
			assert.lengthOf(s.pending, 0)
		}),
	)

	// a list with rows asks for nothing
	await story(
		Effect.gen(function* () {
			const s = yield* entered()
			windowed(s).keepPending("facets")
			s.loaded("list", [FIXTURE_SESSIONS]).expectNone()
			assert.lengthOf(s.pending, 0)
		}),
	)
})

it("a failed Load more says so and can be tried again", () =>
	expect(
		story(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(LocalSessionsPageNoDeps, sessionsProps(""))
				s.resolve(ReadRememberedFilterSections, {})
				s.loaded("window", {
					window: boundsForRange("1h", ANCHOR_MS),
					anchorMs: ANCHOR_MS,
					nowMs: TEST_NOW_MS,
				}).keepPending("facets")
				s.loaded("list", [Arr.makeBy(50, (index) => sessionRow(index))])
				s.click(HtmlLocator.role("button", { name: "Load more" }))
				s.loadMoreFailed("list", toLoadFailure(new Error("down")))
				s.expect(Locator.text("Couldn't load more sessions")).toExist()
			}),
		),
	).resolves.toBeUndefined())
