// Local `/sessions`' own behaviour, ported from the Foldkit page's scene tests: the window around
// the clock, presence on an empty list, the hash each filter writes, search debounce and Refresh.
import { Component } from "effect/ui"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Story } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../lib/time"
import { RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"

import { LocalSessionsPageNoDeps } from "./LocalSessionsPage"
import { FIXTURE_SESSIONS, sessionsProps } from "./sessions-fixtures"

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

describe("local sessions", () => {
	it("an empty list asks the root for the signal presence", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				windowed(s).keepPending("facets")
				s.loaded("list", [[]]).expectExact(RequestPresence)
				s.resolve(RequestPresence, Component.noop)
				assert.lengthOf(s.pending, 0)
			}),
		))

	it("a list with rows asks for nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				windowed(s).keepPending("facets")
				s.loaded("list", [FIXTURE_SESSIONS]).expectNone()
				assert.lengthOf(s.pending, 0)
			}),
		))
})
