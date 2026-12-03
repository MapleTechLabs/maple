// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { Effect } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { BOARDS, entered, navigated, run } from "./story-kit"
import { DebounceDashboardsSearch, ListMessage, SaveListPreferences } from "./messages"
import { CreateDashboard, DeleteListedDashboard, SaveDashboardTags } from "./writes"

const FAILED = { message: "Dashboard persistence is temporarily unavailable", isRejected: false }

describe("dashboards list", () => {
	it("search debounces into ?q and a stale debounce is dropped", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ChangedSearchDraft({ value: " pay " })).expectExact(
					DebounceDashboardsSearch,
				)
				s.resolve(
					DebounceDashboardsSearch,
					ListMessage.ElapsedSearchDebounce({ generation: 0 }),
				).expectNone()
				s.send(ListMessage.ChangedSearchDraft({ value: " pay " }))
				s.resolve(
					DebounceDashboardsSearch,
					ListMessage.ElapsedSearchDebounce({ generation: s.model.searchGeneration }),
				)
				assert.deepStrictEqual(navigated(s), { url: "/dashboards?q=pay", isReplace: true })
			}),
		))

	it("starring writes the favorites; starring again unstars", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ToggledFavorite({ id: "dash_platform" })).expectExact(SaveListPreferences)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					favorites: ["dash_platform"],
					sort: null,
				})
				s.resolve(SaveListPreferences, Component.noop)
				s.send(ListMessage.ToggledFavorite({ id: "dash_platform" }))
				assert.deepStrictEqual(s.pending[0]?.command.args, { favorites: [], sort: null })
				s.resolve(SaveListPreferences, Component.noop)
			}),
		))

	it("Create is guarded while one is in flight and opens the new board in edit mode", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ClickedCreate()).expectExact(CreateDashboard)
				s.keepPending(CreateDashboard).send(ListMessage.ClickedCreate())
				s.expectExact(CreateDashboard)
				s.resolve(CreateDashboard, ListMessage.SucceededCreate({ id: "dash_new" }))
				assert.deepStrictEqual(navigated(s), {
					url: "/dashboards/dash_new?mode=edit",
					isReplace: false,
				})
			}),
		))

	it("confirming a delete sends it once; a failed write turns the list read-only", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.PickedRowAction({ rowId: "dash_platform", value: "delete" }))
				assert.isTrue(s.model.isDeleteOpen)
				s.send(ListMessage.ClickedConfirmDelete()).expectExact(DeleteListedDashboard)
				assert.isTrue(s.model.isDeleting)
				s.keepPending(DeleteListedDashboard).send(ListMessage.ClickedConfirmDelete())
				s.expectExact(DeleteListedDashboard)
				// The dialog stays while the delete runs.
				s.send(ListMessage.RequestedCloseDeleteDialog())
				assert.isTrue(s.model.isDeleteOpen)
				s.resolve(DeleteListedDashboard, ListMessage.FailedDelete({ failure: FAILED }))
				assert.strictEqual(s.model.persistenceError, FAILED.message)
				assert.isFalse(s.model.isDeleting)
				assert.isFalse(s.model.isDeleteOpen)
				s.send(ListMessage.ClickedCreate()).expectNone()
			}),
		))

	it("the tag editor's save writes the dashboard's tags", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.PickedRowAction({ rowId: "dash_platform", value: "tags" }))
				assert.isTrue(s.model.isTagEditorOpen)
				assert.strictEqual(s.model.pendingTags?.id, "dash_platform")
				s.send(ListMessage.SavedTags({ tags: ["api", "slo"] })).expectExact(SaveDashboardTags)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					orgId: "org_story",
					id: "dash_platform",
					tags: ["api", "slo"],
				})
				assert.isNull(s.model.pendingTags)
				assert.isFalse(s.model.isTagEditorOpen)
				s.resolve(SaveDashboardTags, ListMessage.SucceededSaveTags({ sync: "Synced" })).expectNone()
			}),
		))

	it("a picked tag filters through the URL; clearing drops the filter", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.ChangedTagFilter({ selected: ["slo"], cause: "Picked" }))
				const url = navigated(s)
				expect(decodeURIComponent(JSON.stringify(url))).toContain("slo")
				s.send(ListMessage.ChangedTagFilter({ selected: [], cause: "Cleared" }))
				assert.deepStrictEqual(navigated(s), { url: "/dashboards", isReplace: true })
			}),
		))

	it("a picked sort goes into the URL and becomes the stored default", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.PickedSort({ value: "widgets" }))
				s.expectExact(Navigate, SaveListPreferences)
				assert.strictEqual(s.model.storedSort, "widgets")
				s.resolve(Navigate, Component.noop).resolve(SaveListPreferences, Component.noop)
				s.send(ListMessage.PickedSort({ value: "nonsense" })).expectNone()
			}),
		))
})

describe("dashboards list keys", () => {
	const press = (s: Effect.Success<ReturnType<typeof entered>>, key: string) => {
		s.send(ListMessage.PressedListKey({ key }))
		if (s.pending.length > 0) s.resolve(HtmlCommand.ScrollIntoView, { found: true })
	}

	it("J and K move the focus through the rows in their sorted order, and Escape clears it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				// Newest-updated first: Payment (Oct 1), then Platform and Checkout (Sep 28).
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_payment")
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_platform")
				press(s, "k")
				assert.strictEqual(s.model.focusedId, "dash_payment")
				s.send(ListMessage.PressedListKey({ key: "Escape" })).expectNone()
				assert.isNull(s.model.focusedId)
			}),
		))

	it("Enter follows the focused row's link", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				press(s, "j")
				s.send(ListMessage.PressedListKey({ key: "Enter" }))
				assert.deepStrictEqual(navigated(s), { url: "/dashboards/dash_payment", isReplace: false })
			}),
		))

	it("starred rows come first, and the focus stays on its dashboard when a star moves it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ favorites: ["dash_empty"] })
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_empty")
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_payment")
				s.send(ListMessage.ToggledFavorite({ id: "dash_payment" })).resolve(
					SaveListPreferences,
					Component.noop,
				)
				// Starred rows sort among themselves: Payment (newer) now leads, Checkout follows it.
				assert.strictEqual(s.model.focusedId, "dash_payment")
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_empty")
			}),
		))

	it("a new search or sort starts the focus over; the box keeps a search it sent itself", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ rows: BOARDS })
				press(s, "j")
				s.send(ListMessage.ReadRoute({ href: "/dashboards?sort=widgets", q: "" }))
				assert.isNull(s.model.focusedId)
				s.send(ListMessage.ChangedSearchDraft({ value: "pay " })).keepPending(
					DebounceDashboardsSearch,
				)
				s.send(ListMessage.ReadRoute({ href: "/dashboards?q=pay", q: "pay" }))
				assert.strictEqual(s.model.searchDraft, "pay ")
				s.send(ListMessage.ReadRoute({ href: "/dashboards?q=other", q: "other" }))
				assert.strictEqual(s.model.searchDraft, "other")
				// The stale debounce sends nothing.
				s.resolve(
					DebounceDashboardsSearch,
					ListMessage.ElapsedSearchDebounce({ generation: 0 }),
				).expectNone()
			}),
		))
})
