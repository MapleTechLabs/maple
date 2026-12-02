// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2Investigation } from "@maple/domain/http/v2"
import { Component } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { InvestigationsSearch } from "../../../../route/search"
import { Navigate, ShowToast } from "../../../app-requests"
import { LIST_NOW, listInvestigation, listPage } from "./fixture-wire"
import { listFixtureProps } from "./fixtures"
import { InvestigationsListNoDeps } from "./ListPage"
import {
	CreateQuestion,
	DebounceInvestigationsSearch,
	ListMessage,
	ReadListClock,
	RetryInvestigationsPage,
} from "./messages"

type Search = typeof InvestigationsSearch.Type

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const DOWN = toLoadFailure(new Error("down"))

const newest = listInvestigation(4, 10, { title: "Checkout latency regression", status: "diagnosed" })
const older = listInvestigation(5, 20, { title: "Search index lag", status: "diagnosed" })
const oldest = listInvestigation(6, 30, { title: "Export job retries", status: "diagnosed" })
const ROWS = [oldest, newest, older]

/** The list entered on `search` with its clock read; its reads wait until a test answers them. */
const entered = (search: Search = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(InvestigationsListNoDeps, listFixtureProps(search))
		s.expectExact(ReadListClock).resolve(ReadListClock, ListMessage.ReadClock({ nowMs: LIST_NOW }))
		s.keepPending("presence").keepPending("budget")
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const FIRST = { orgId: "org_parity", cursor: null }

const withRows = (s: Scene, rows: ReadonlyArray<V2Investigation> = ROWS, nextCursor: string | null = null) =>
	s.loaded("pages", FIRST, listPage(rows, nextCursor))

/** The one navigation the page asked for, answered. */
const navigated = (s: Scene) => {
	s.expectExact(Navigate)
	const args = s.pending[0]?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

/** The URL the one navigation asked for, decoded. */
const navigatedUrl = (s: Scene) => {
	const args = navigated(s)
	return typeof args === "object" && args !== null && "url" in args
		? decodeURIComponent(String(args.url))
		: null
}

const pagesArgs = (s: Scene) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "pages"))?.args

describe("investigations list", () => {
	it("entry reads the clock, page one, the triage budget and the signal presence", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.strictEqual(s.model.nowMs, LIST_NOW)
				expect(pagesArgs(s)).toEqual([FIRST])
				s.keepPending("pages")
				expect(Arr.map(s.queryInfo, (info) => info.name)).toEqual(
					expect.arrayContaining(["pages", "budget", "presence"]),
				)
			}),
		))

	it("the investigate bar creates once and navigates to the new investigation", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				withRows(s)
				s.send(ListMessage.ChangedSubject({ value: " Why is checkout slow? " }))
					.send(ListMessage.SubmittedSubject())
					.expectExact(CreateQuestion)
				assert.deepStrictEqual(s.pending[0]?.command.args, { title: "Why is checkout slow?" })
				assert.strictEqual(s.model.subject, "")
				// A suggestion while the create runs starts nothing.
				s.keepPending(CreateQuestion).send(ListMessage.ClickedSuggestion({ title: "again" }))
				s.expectExact(CreateQuestion)
				s.resolve(CreateQuestion, ListMessage.SucceededCreate({ id: "inv-1" }))
				assert.isFalse(s.model.isCreating)
				assert.deepStrictEqual(navigated(s), { url: "/investigations/inv-1", isReplace: false })
			}),
		))

	it("an empty subject starts nothing; a failed create toasts and frees the bar", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				withRows(s)
				s.send(ListMessage.ChangedSubject({ value: "   " })).send(ListMessage.SubmittedSubject())
				s.expectExact()
				s.send(ListMessage.ClickedSuggestion({ title: "What changed?" })).expectExact(CreateQuestion)
				s.resolve(CreateQuestion, ListMessage.FailedCreate({ failure: DOWN }))
				assert.isFalse(s.model.isCreating)
				s.expectExact(ShowToast)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "error",
					title: DOWN.title,
					description: DOWN.message,
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("search is debounced into the URL", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				withRows(s)
				s.send(ListMessage.ChangedSearchDraft({ value: "pool" })).expectExact(
					DebounceInvestigationsSearch,
				)
				s.resolve(DebounceInvestigationsSearch, ListMessage.ElapsedSearchDebounce({ generation: 0 }))
				s.expectExact()
				s.send(ListMessage.ElapsedSearchDebounce({ generation: 1 }))
				assert.deepStrictEqual(navigated(s), { url: "/investigations?q=pool", isReplace: false })
			}),
		))

	it("the view, kind and sort pickers write the URL, their defaults leaving it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ kind: "alert", sort: "severity" })
				withRows(s)
				s.send(ListMessage.SelectedView({ value: "history" }))
				assert.strictEqual(navigatedUrl(s), "/investigations?view=history&kind=alert&sort=severity")
				s.send(ListMessage.SelectedView({ value: "active" }))
				s.expectExact()
				s.send(ListMessage.PickedKind({ value: "all" }))
				assert.strictEqual(navigatedUrl(s), "/investigations?sort=severity")
				s.send(ListMessage.PickedKind({ value: "question" }))
				assert.strictEqual(navigatedUrl(s), "/investigations?kind=question&sort=severity")
				s.send(ListMessage.PickedSort({ value: "updated:asc" }))
				assert.strictEqual(navigatedUrl(s), "/investigations?kind=alert&dir=asc")
				s.send(ListMessage.PickedSort({ value: "updated:desc" }))
				assert.strictEqual(navigatedUrl(s), "/investigations?kind=alert")
				s.send(ListMessage.ClickedClearFilters())
				assert.strictEqual(navigatedUrl(s), "/investigations?sort=severity")
			}),
		))

	it("J and K move the focus through the rows in their sorted order, and Escape clears it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.notInclude(s.subscriptions, "investigations-list-keys:true")
				withRows(s)
				assert.include(s.subscriptions, "investigations-list-keys:true")
				// A step scrolls the focused row into view.
				const press = (key: string) =>
					s
						.send(ListMessage.PressedListKey({ key }))
						.expectExact(HtmlCommand.ScrollIntoView)
						.resolve(HtmlCommand.ScrollIntoView, { found: true })
				press("j")
				assert.strictEqual(s.model.focusedIndex, 0)
				press("ArrowDown")
				press("j")
				press("j")
				assert.strictEqual(s.model.focusedIndex, 2)
				press("k")
				assert.strictEqual(s.model.focusedIndex, 1)
				// Enter opens the focused row (the sorted second: Search index lag) as a click on it does.
				s.send(ListMessage.PressedListKey({ key: "Enter" }))
				assert.strictEqual(navigatedUrl(s), `/investigations/${older.id}`)
				s.send(ListMessage.ClickedRow({ id: older.id }))
				assert.strictEqual(navigatedUrl(s), `/investigations/${older.id}`)
				s.send(ListMessage.PressedListKey({ key: "Escape" })).expectNone()
				assert.isNull(s.model.focusedIndex)
				s.send(ListMessage.PressedListKey({ key: "Enter" }))
				s.expectExact()
			}),
		))

	it("a new view, search or sort starts the focus over; the box keeps a search it sent itself", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				withRows(s)
				s.send(ListMessage.PressedListKey({ key: "j" })).resolve(HtmlCommand.ScrollIntoView, {
					found: true,
				})
				assert.strictEqual(s.model.focusedIndex, 0)
				s.send(ListMessage.ReadRoute({ href: "/investigations?dir=asc", q: "" }))
				assert.isNull(s.model.focusedIndex)
				s.send(ListMessage.ChangedSearchDraft({ value: "lag " })).keepPending(
					DebounceInvestigationsSearch,
				)
				s.send(ListMessage.ReadRoute({ href: "/investigations?q=lag", q: "lag" }))
				assert.strictEqual(s.model.searchDraft, "lag ")
				s.send(ListMessage.ReadRoute({ href: "/investigations?q=other", q: "other" }))
				assert.strictEqual(s.model.searchDraft, "other")
				// The stale debounce sends nothing.
				s.resolve(
					DebounceInvestigationsSearch,
					ListMessage.ElapsedSearchDebounce({ generation: 0 }),
				).expectNone()
			}),
		))

	it("Load more asks for the next page once; a failed first page is read again on Try again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				withRows(s, ROWS, "cursor-2")
				s.send(ListMessage.ClickedLoadMore({ cursor: "cursor-2" })).keepPending("pages")
				s.send(ListMessage.ClickedLoadMore({ cursor: "cursor-2" }))
				expect(pagesArgs(s)).toEqual([FIRST, { orgId: "org_parity", cursor: "cursor-2" }])
				const failed = yield* entered()
				failed.loadFailed("pages", FIRST, DOWN)
				failed.send(ListMessage.ClickedRetry()).expectExact(RetryInvestigationsPage)
				assert.deepStrictEqual(failed.pending[0]?.command.args, FIRST)
				failed.resolve(RetryInvestigationsPage, Component.noop)
			}),
		))
})
