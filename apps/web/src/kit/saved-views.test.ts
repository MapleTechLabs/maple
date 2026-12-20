import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { SavedViewId, UserId } from "@maple/domain/http"
import type { SavedViewState } from "@maple/domain/saved-views"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Array as Arr, Effect, Record as Rec, Result, Schema, type Scope } from "effect"
import { describe, it } from "vitest"
import type { SavedView } from "./saved-views/model"
import { ITEM, viewItem } from "./saved-views/update"
import {
	CreateSavedView,
	DeleteSavedView,
	FetchSavedViews,
	RenameSavedView,
	SavedViewsEvents,
	SavedViewsMessage,
	SavedViewsNoDeps,
	type SavedViewsProps,
	SetSavedViewVisibility,
	UpdateSavedViewState,
} from "./SavedViews"

const viewId = (suffix: string) =>
	Schema.decodeSync(SavedViewId)(`00000000-0000-4000-8000-0000000000${suffix}`)
const ANA = Schema.decodeSync(UserId)("user_ana")
const BEN = Schema.decodeSync(UserId)("user_ben")

type Search = SavedViewState["search"]

/** A stand-in explorer's URL: its params, so two states match when their params do. */
const hrefOf = (state: SavedViewState) =>
	`/logs?${Arr.join(
		Arr.map(
			Rec.toEntries(state.search),
			([key, value]) => `${key}=${typeof value === "string" ? value : ""}`,
		),
		"&",
	)}`

const propsOf = (search: Search, initialMenuOpen = false): SavedViewsProps => ({
	id: "views",
	surface: "logs",
	current: { search },
	hrefOf,
	initialMenuOpen,
})

const ERRORS: Search = { severities: "ERROR", timePreset: "1h" }
const WARNINGS: Search = { severities: "WARN", timePreset: "1h" }
const CHECKOUT: Search = { services: "checkout" }

const saved = (suffix: string, name: string, search: Search, over: Partial<SavedView> = {}): SavedView => ({
	id: viewId(suffix),
	surface: "logs",
	name,
	state: { search },
	visibility: "private",
	ownerUserId: ANA,
	ownerName: null,
	isOwner: true,
	canDelete: true,
	createdAt: 0,
	updatedAt: 0,
	...over,
})

const MINE = saved("0a", "Errors", ERRORS)
const MINE_TOO = saved("0b", "Warnings", WARNINGS)
const THEIRS = saved("0c", "Checkout", CHECKOUT, {
	visibility: "org",
	ownerUserId: BEN,
	ownerName: "Ben Okafor",
	isOwner: false,
	canDelete: false,
})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const text = (value: string) => Locator.text(value)
const form = Locator.tag("form")
const nameField = role("textbox", { name: "Name" })

/** The list's first read, answered with `views`. */
const answered = (views: ReadonlyArray<SavedView>) =>
	SavedViewsMessage.CompletedFetchViews({ revision: 0, result: Result.succeed(views) })

/** The control mounted over `search`, its first read answered with `views`. */
const mountedWith = (views: ReadonlyArray<SavedView>, search: Search, isMenuOpen = false) =>
	Effect.map(HtmlScene.make(SavedViewsNoDeps, propsOf(search, isMenuOpen)), (s) =>
		s.resolve(FetchSavedViews.make({ surface: "logs", revision: 0 }), answered(views)),
	)

const REFUSED = toLoadFailure("no")

const picked = (value: string) => MenuEvents.SelectedItem({ value })
const shareToggled = MenuEvents.ToggledCheckbox({ value: ITEM.share })

const OPENED_ERRORS = SavedViewsEvents.OpenedView({
	url: "/logs?severities=ERROR&timePreset=1h",
	search: ERRORS,
})

describe("saved views control", () => {
	it("an opened view whose params were edited reads Edited, with update, save as new and discard", async () => {
		await expectSteps(
			Effect.gen(function* () {
				const edited = { ...ERRORS, timePreset: "24h" }
				const s = yield* mountedWith([MINE], ERRORS, true)
				s.childEmit(Menu, picked(viewItem(MINE.id)))
					.emitted(OPENED_ERRORS)
					// The page moved on to other params; the view stays the page's view.
					.props((props) => ({ ...props, current: { search: edited } }))
					.expect(role("button", { name: /Errors\s*Edited/ }))
					.toExist()
					.expect(role("menuitem", { name: "Update view" }))
					.toExist()
					.expect(role("menuitem", { name: "Save as new…" }))
					.toExist()
					.expect(role("menuitem", { name: "Discard changes" }))
					.toExist()
					.childEmit(Menu, picked(ITEM.discard))
					.emitted(OPENED_ERRORS)
					.childEmit(Menu, picked(ITEM.update))
					.expectExact(UpdateSavedViewState.make({ viewId: MINE.id, state: { search: edited } }))
					// An updated view is the page's params again.
					.resolve(
						UpdateSavedViewState,
						SavedViewsMessage.CompletedUpdateView({
							action: "update",
							viewId: MINE.id,
							sharedBefore: null,
							result: Result.succeed({ ...MINE, state: { search: edited } }),
						}),
					)
					.expect(text("Edited"))
					.toBeAbsent()
			}),
		)

		// an org admin can delete a shared view they do not own
		await expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([{ ...THEIRS, canDelete: true }], CHECKOUT, true)
				s.expect(role("menuitem", { name: "Delete…" }))
					.toExist()
					.expect(role("menuitem", { name: "Rename…" }))
					.toBeAbsent()
			}),
		)

		// renaming opens on the current name and lands the new one in the button
		await expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE, MINE_TOO], ERRORS)
				s.childEmit(Menu, picked(ITEM.rename))
					.expect(role("dialog", { name: "Rename view" }))
					.toExist()
					.expect(nameField)
					.toHaveValue("Errors")
					// Sharing is the menu's toggle, not part of a rename.
					.expect(role("checkbox", { name: "Share with organization" }))
					.toBeAbsent()
					.type(nameField, "Production errors")
					.submit(form)
					.expectExact(
						RenameSavedView.make({ viewId: MINE.id, name: "Production errors", requestId: 1 }),
					)
					.resolve(
						RenameSavedView,
						SavedViewsMessage.CompletedRenameView({
							requestId: 1,
							result: Result.succeed({ ...MINE, name: "Production errors" }),
						}),
					)
					.expect(role("button", { name: "Production errors" }))
					.toExist()
			}),
		)

		// sharing toggles at once and is undone when the write is refused, with a toast
		await expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], ERRORS, true)
				s.childEmit(Menu, shareToggled)
					.expectExact(SetSavedViewVisibility.make({ viewId: MINE.id, visibility: "org" }))
					.keepPending(SetSavedViewVisibility)
					.expect(role("menuitemcheckbox", { name: "Share with organization" }))
					.toHaveAttribute("aria-checked", "true")
					// One write at a time: a second toggle waits for the first.
					.childEmit(Menu, shareToggled)
					.expectExact(SetSavedViewVisibility.make({ viewId: MINE.id, visibility: "org" }))
					.resolve(
						SetSavedViewVisibility,
						SavedViewsMessage.CompletedUpdateView({
							action: "share",
							viewId: MINE.id,
							sharedBefore: "private",
							result: Result.fail(REFUSED),
						}),
					)
					.emitted(
						SavedViewsEvents.RequestedToast({
							type: "error",
							title: "Couldn't change sharing",
							description: REFUSED.message,
						}),
					)
					// The toggle is undone at once, not left for the refresh to correct.
					.expect(role("menuitemcheckbox", { name: "Share with organization" }))
					.toHaveAttribute("aria-checked", "false")
					.expectExact(FetchSavedViews.make({ surface: "logs", revision: 1 }))
					.resolve(
						FetchSavedViews,
						SavedViewsMessage.CompletedFetchViews({
							revision: 1,
							result: Result.succeed([MINE]),
						}),
					)
			}),
		)
	})

	it("an update answered after its view was deleted does not bring the view back", async () => {
		await expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE, MINE_TOO], ERRORS)
				s.childEmit(Menu, picked(viewItem(MINE.id)))
					.emitted(OPENED_ERRORS)
					.props((props) => ({ ...props, current: { search: CHECKOUT } }))
					.childEmit(Menu, picked(ITEM.update))
					.keepPending(UpdateSavedViewState)
					.childEmit(Menu, picked(ITEM.delete))
					.click(role("button", { name: "Delete view" }))
					.resolve(
						DeleteSavedView,
						SavedViewsMessage.CompletedDeleteView({
							viewId: MINE.id,
							result: Result.succeed(undefined),
						}),
					)
					.resolve(
						UpdateSavedViewState,
						SavedViewsMessage.CompletedUpdateView({
							action: "update",
							viewId: MINE.id,
							sharedBefore: null,
							result: Result.succeed(MINE),
						}),
					)
					// Back on the deleted view's params, nothing names it.
					.props((props) => ({ ...props, current: { search: ERRORS } }))
					.expect(role("button", { name: "Views" }))
					.toExist()
			}),
		)

		// an answer for an earlier save leaves a later dialog and its pending write alone
		await expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], WARNINGS)
				s.childEmit(Menu, picked(ITEM.save))
					.type(nameField, "Warnings")
					.submit(form)
					.resolve(
						CreateSavedView,
						SavedViewsMessage.CompletedCreateView({
							requestId: 1,
							result: Result.fail(toLoadFailure("Taken")),
						}),
					)
					.childEmit(Dialog, "views-form", DialogEvents.RequestedClose())
					.childEmit(Menu, picked(ITEM.save))
					.type(nameField, "Warnings 2")
					.submit(form)
					.expectExact(
						CreateSavedView.make({
							surface: "logs",
							name: "Warnings 2",
							state: { search: WARNINGS },
							visibility: "private",
							requestId: 2,
						}),
					)
					// A duplicate answer for the first write arrives while the second is out.
					.resolve(
						CreateSavedView,
						SavedViewsMessage.CompletedCreateView({
							requestId: 1,
							result: Result.fail(toLoadFailure("Taken")),
						}),
					)
					.expect(role("dialog", { name: "Save view" }))
					.toExist()
					.expect(role("alert"))
					.toBeAbsent()
					.expect(role("button", { name: "Save view" }))
					.toBeDisabled()
			}),
		)
	})
})
