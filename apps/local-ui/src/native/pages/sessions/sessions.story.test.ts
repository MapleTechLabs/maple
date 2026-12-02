// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Local `/sessions`' own behaviour, ported from the Foldkit page's scene tests: the window around
// the clock, presence on an empty list, the hash each filter writes, search debounce and Refresh.
import { Component } from "@effect/ui"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { Navigate, RefetchedInPlace, RequestPresence } from "../../outbox"
import { TEST_NOW_MS } from "../../testing/context"
import { CompleteSessionsReloadSpin, LocalSessionsMessage, RefreshSessions, WaitSessionsSearch } from "./def"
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

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const takeArgs = (s: Steps, command: { readonly key: string }) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === command.key))?.command.args

describe("local sessions", () => {
	it("entry reads the clock, then asks for the list and its facets in the minute's window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("browser=Chrome")
				assert.deepStrictEqual(argsOf(s, "window"), { range: "1h", refreshVersion: 0 })
				assert.strictEqual(argsOf(s, "list"), undefined)
				windowed(s).keepPending("list").keepPending("facets")
				const bounds = boundsForRange("1h", ANCHOR_MS)
				assert.deepInclude(argsOf(s, "list"), { browser: "Chrome", errorsOnly: false, ...bounds })
				assert.deepStrictEqual(argsOf(s, "facets"), argsOf(s, "list"))
			}),
		))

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

	it("a facet toggles its value in the hash, replacing the entry", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered("browser=Chrome")
				windowed(s).keepPending("list").keepPending("facets")
				s.send(
					LocalSessionsMessage.ToggledFacetOption({ param: "browser", name: "Chrome" }),
				).expectExact(Navigate)
				assert.deepStrictEqual(takeArgs(s, Navigate), { hash: "#/sessions", isReplace: true })
				s.resolve(Navigate, Component.noop)
				s.send(LocalSessionsMessage.ToggledErrorsOnly()).expectExact(Navigate)
				assert.deepInclude(takeArgs(s, Navigate), { hash: "#/sessions?browser=Chrome&errors=1" })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("a typed search commits to the hash after the debounce; a superseded wait does nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				windowed(s).keepPending("list").keepPending("facets")
				s.send(LocalSessionsMessage.ChangedSearch({ text: "car" })).expectExact(WaitSessionsSearch)
				s.keepPending(WaitSessionsSearch)
				s.send(LocalSessionsMessage.ChangedSearch({ text: " cart " })).expectHas(WaitSessionsSearch)
				// The first wait elapses superseded and does nothing; the second commits.
				s.resolve(WaitSessionsSearch, LocalSessionsMessage.ElapsedSearchDebounce({ version: 1 }))
				assert.isUndefined(takeArgs(s, Navigate))
				s.resolve(WaitSessionsSearch, LocalSessionsMessage.ElapsedSearchDebounce({ version: 2 }))
				assert.deepStrictEqual(takeArgs(s, Navigate), { hash: "#/sessions?q=cart", isReplace: true })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("Refresh reads the clock again, refetches the reads and tells the root", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				windowed(s).keepPending("list").keepPending("facets")
				s.send(LocalSessionsMessage.ClickedRefresh()).expectExact(
					RefreshSessions,
					RefetchedInPlace,
					CompleteSessionsReloadSpin,
				)
				assert.isTrue(s.model.isReloading)
				assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
				s.resolve(RefreshSessions, Component.noop)
				s.resolve(RefetchedInPlace, Component.noop)
				s.resolve(
					CompleteSessionsReloadSpin,
					LocalSessionsMessage.CompletedReloadSpin({ version: 1 }),
				)
				assert.isFalse(s.model.isReloading)
				s.keepPending("window")
			}),
		))

	it("the stale-data notice's Try again refreshes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				windowed(s).keepPending("list").keepPending("facets")
				assert.include(s.subscriptions, "island-refresh")
				s.subscription("island-refresh", LocalSessionsMessage.ClickedRefresh()).expectExact(
					RefreshSessions,
					RefetchedInPlace,
					CompleteSessionsReloadSpin,
				)
				s.resolve(RefreshSessions, Component.noop)
				s.resolve(RefetchedInPlace, Component.noop)
				s.resolve(
					CompleteSessionsReloadSpin,
					LocalSessionsMessage.CompletedReloadSpin({ version: 1 }),
				)
				s.keepPending("window")
			}),
		))
})
