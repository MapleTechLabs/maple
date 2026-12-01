// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { SavedViewId, UserId } from "@maple/domain/http"
import type { SavedViewState } from "@maple/domain/saved-views"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { componentHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as FoldkitMenu from "@maple/views/ui/menu"
import { Array as Arr, Effect, Layer, Record as Rec, Result, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import {
	Delete,
	Form,
	init as foldkitInit,
	type Model as FoldkitModel,
	type SavedView,
} from "../../page/kit/saved-views/model"
import type { Explorer } from "../../page/kit/saved-views/state"
import { ITEM, viewItem } from "../../page/kit/saved-views/update"
import { control } from "../../page/kit/saved-views/view"
import {
	CreateSavedView,
	DeleteSavedView,
	FetchSavedViews,
	initSavedViews,
	RenameSavedView,
	SavedViewsEvents,
	SavedViewsMessage,
	SavedViewsModel,
	SavedViewsNoDeps,
	type SavedViewsProps,
	SavedViewsView,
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

const explorerOf = (search: Search): Explorer => ({ surface: "logs", current: { search }, hrefOf })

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

/** The control's Model with `views` listed, and any other fields. */
const listed = (views: ReadonlyArray<SavedView>, over: Partial<SavedViewsModel> = {}): SavedViewsModel => ({
	...initSavedViews(),
	views,
	isLoading: false,
	...over,
})

/** The same state as the Foldkit control holds it. */
const foldkitModel = (model: SavedViewsModel, isMenuOpen: boolean): FoldkitModel => {
	const base = foldkitInit("views")
	const { isFormOpen, isDeleteOpen, ...rest } = model
	return {
		...base,
		...rest,
		menu: FoldkitMenu.init(base.menu.id, { isOpen: isMenuOpen }),
		formDialog: FoldkitDialog.init(base.formDialog.id, "dialog", { isOpen: isFormOpen }),
		deleteDialog: FoldkitDialog.init(base.deleteDialog.id, "alert-dialog", { isOpen: isDeleteOpen }),
	}
}

/** Draws the control at a given Model, as a page would at that moment. */
const ParityHost = Html.component({
	name: "SavedViewsParityHost",
	props: Schema.Struct({
		search: Schema.Record(Schema.String, Schema.Json),
		isMenuOpen: Schema.Boolean,
		model: SavedViewsModel,
	}),
	model: Schema.Struct({}),
	message: SavedViewsMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => SavedViewsView(h, propsOf(h.props.search, h.props.isMenuOpen), h.props.model),
})

type ParityState = Readonly<{ name: string; search: Search; model: SavedViewsModel; isMenuOpen: boolean }>

const PARITY_STATES: ReadonlyArray<ParityState> = [
	{ name: "loading", search: {}, model: initSavedViews(), isMenuOpen: true },
	{
		name: "first load failed",
		search: {},
		model: { ...initSavedViews(), isLoading: false, loadFailure: toLoadFailure("list down") },
		isMenuOpen: true,
	},
	{ name: "no views", search: ERRORS, model: listed([]), isMenuOpen: true },
	{ name: "own and shared", search: {}, model: listed([MINE, MINE_TOO, THEIRS]), isMenuOpen: true },
	{ name: "on a view, closed", search: ERRORS, model: listed([MINE, MINE_TOO]), isMenuOpen: false },
	{ name: "on a view, open", search: ERRORS, model: listed([MINE, MINE_TOO]), isMenuOpen: true },
	{
		name: "edited, writing",
		search: { ...ERRORS, timePreset: "24h" },
		model: listed([MINE], { activeViewId: MINE.id, isWriting: true }),
		isMenuOpen: true,
	},
	{
		name: "someone else's, edited",
		search: { services: "cart" },
		model: listed([THEIRS], { activeViewId: THEIRS.id }),
		isMenuOpen: true,
	},
	{
		name: "save dialog with an error",
		search: WARNINGS,
		model: listed([MINE], {
			isFormOpen: true,
			form: Form.Editing({
				mode: "save",
				viewId: null,
				name: "Errors",
				isShared: true,
				error: "Taken",
			}),
		}),
		isMenuOpen: false,
	},
	{
		name: "rename dialog pending",
		search: ERRORS,
		model: listed([MINE], {
			isFormOpen: true,
			lastRequestId: 1,
			form: Form.Submitting({
				mode: "rename",
				viewId: MINE.id,
				name: "Production",
				isShared: false,
				error: null,
				requestId: 1,
			}),
		}),
		isMenuOpen: false,
	},
	{
		name: "delete dialog, shared, refused",
		search: ERRORS,
		model: listed([{ ...MINE, visibility: "org" }], {
			isDeleteOpen: true,
			delete: Delete.Confirming({ view: { ...MINE, visibility: "org" }, error: "Only the owner" }),
		}),
		isMenuOpen: false,
	},
	{
		name: "delete dialog, deleting",
		search: ERRORS,
		model: listed([MINE], { isDeleteOpen: true, delete: Delete.Deleting({ view: MINE }) }),
		isMenuOpen: false,
	},
]

describe("saved views parity", () => {
	it.each(PARITY_STATES)("$name", async ({ search, model, isMenuOpen }) => {
		const want = await foldkitHtml((h) =>
			control(h, {
				slotId: "views",
				model: foldkitModel(model, isMenuOpen),
				explorer: explorerOf(search),
				toMessage: (message) => message,
			}),
		)
		const got = await componentHtml(ParityHost, { search, isMenuOpen, model }, Layer.empty)
		expect(firstDifference(want, got)).toBeNull()
	})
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
	it("with no views the menu says what a view is and offers to save one", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([], ERRORS, true)
				s.expect(role("button", { name: "Views" }))
					.toExist()
					.expect(text("A view keeps this page's filters and time range under a name."))
					.toExist()
					.expect(role("menuitem", { name: "Save view…" }))
					.toExist()
					.expect(text("Your views"))
					.toBeAbsent()
			}),
		))

	it("lists the viewer's own views, then shared ones with their owner", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE, MINE_TOO, THEIRS], {}, true)
				s.expect(text("Your views"))
					.toExist()
					.expect(text("Shared"))
					.toExist()
					.expect(role("menuitem", { name: "Errors" }))
					.toExist()
					.expect(role("menuitem", { name: "Warnings" }))
					.toExist()
					.expect(role("menuitem", { name: /Checkout\s*Ben Okafor/ }))
					.toExist()
			}),
		))

	it("pressing the button reads the list again, and a failed refresh keeps the views it had", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], {})
				s.fire(role("button", { name: "Views" }), "pointerdown")
					.expectExact(FetchSavedViews.make({ surface: "logs", revision: 0 }))
					.resolve(
						FetchSavedViews,
						SavedViewsMessage.CompletedFetchViews({
							revision: 0,
							result: Result.fail(toLoadFailure("list down")),
						}),
					)
					.childEmit(Menu, picked(viewItem(MINE.id)))
					.emitted(OPENED_ERRORS)
			}),
		))

	it("a list read sent before a save does not undo it when it answers late", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], WARNINGS)
				// The button's refresh is still out when the new view is saved.
				s.fire(role("button", { name: "Views" }), "pointerdown")
					.keepPending(FetchSavedViews)
					.childEmit(Menu, picked(ITEM.save))
					.type(nameField, "Warnings")
					.submit(form)
					.resolve(
						CreateSavedView,
						SavedViewsMessage.CompletedCreateView({
							requestId: 1,
							result: Result.succeed(MINE_TOO),
						}),
					)
					.resolve(FetchSavedViews, answered([MINE]))
					.expect(role("button", { name: "Warnings" }))
					.toExist()
			}),
		))

	it("a first load that fails says so and offers to try again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(SavedViewsNoDeps, propsOf({}, true))
				s.resolve(
					FetchSavedViews,
					SavedViewsMessage.CompletedFetchViews({
						revision: 0,
						result: Result.fail(toLoadFailure("list down")),
					}),
				)
					.expect(text("Couldn't load views"))
					.toExist()
					.expect(role("menuitem", { name: "Try again" }))
					.toExist()
					.childEmit(Menu, picked(ITEM.retry))
					.expectExact(FetchSavedViews.make({ surface: "logs", revision: 0 }))
					.resolve(FetchSavedViews, answered([]))
			}),
		))

	it("the button names the view the page's params are, and marks it in the list", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE, MINE_TOO], ERRORS, true)
				s.expect(role("button", { name: "Errors" }))
					.toExist()
					.expect(text("Edited"))
					.toBeAbsent()
					.expect(role("menuitem", { name: "Errors" }))
					.toHaveAttribute("aria-current", "true")
					.expect(role("menuitem", { name: "Warnings" }))
					.toHaveAttribute("aria-current", false)
					// Nothing to save: the params already are the view.
					.expect(role("menuitem", { name: "Save view…" }))
					.toBeAbsent()
					.expect(role("menuitem", { name: "Update view" }))
					.toBeAbsent()
			}),
		))

	it("an opened view whose params were edited reads Edited, with update, save as new and discard", () =>
		expectSteps(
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
		))

	it("someone else's view can be saved as new, never updated, renamed or deleted", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([THEIRS], CHECKOUT, true)
				s.childEmit(Menu, picked(viewItem(THEIRS.id)))
					.emitted(
						SavedViewsEvents.OpenedView({ url: "/logs?services=checkout", search: CHECKOUT }),
					)
					.props((props) => ({ ...props, current: { search: { services: "cart" } } }))
					.expect(role("menuitem", { name: "Save as new…" }))
					.toExist()
					.expect(role("menuitem", { name: "Update view" }))
					.toBeAbsent()
					.expect(role("menuitem", { name: "Rename…" }))
					.toBeAbsent()
					.expect(role("menuitemcheckbox", { name: "Share with organization" }))
					.toBeAbsent()
					.expect(role("menuitem", { name: "Delete…" }))
					.toBeAbsent()
					.childEmit(Menu, picked(ITEM.update))
					.childEmit(Menu, picked(ITEM.rename))
					.childEmit(Menu, picked(ITEM.delete))
					.expectNone()
					.expect(role("dialog"))
					.toBeAbsent()
					.expect(role("alertdialog"))
					.toBeAbsent()
			}),
		))

	it("an org admin can delete a shared view they do not own", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([{ ...THEIRS, canDelete: true }], CHECKOUT, true)
				s.expect(role("menuitem", { name: "Delete…" }))
					.toExist()
					.expect(role("menuitem", { name: "Rename…" }))
					.toBeAbsent()
			}),
		))

	it("saving stores the page's params under the typed name and names the button after it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], WARNINGS)
				s.childEmit(Menu, picked(ITEM.save))
					.expect(role("dialog", { name: "Save view" }))
					.toExist()
					.expect(role("button", { name: "Save view" }))
					.toBeDisabled()
					.type(nameField, "  Warnings  ")
					.click(role("checkbox", { name: "Share with organization" }))
					.expect(role("button", { name: "Save view" }))
					.toBeDisabled(false)
					.submit(form)
					.expectExact(
						CreateSavedView.make({
							surface: "logs",
							name: "Warnings",
							state: { search: WARNINGS },
							visibility: "org",
							requestId: 1,
						}),
					)
					.resolve(
						CreateSavedView,
						SavedViewsMessage.CompletedCreateView({
							requestId: 1,
							result: Result.succeed({ ...MINE_TOO, visibility: "org" }),
						}),
					)
					.expect(role("button", { name: "Warnings" }))
					.toExist()
			}),
		))

	it("a name the viewer already uses keeps the dialog open with the reason; typing clears it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], WARNINGS)
				s.childEmit(Menu, picked(ITEM.save))
					.type(nameField, "Errors")
					.submit(form)
					.resolve(
						CreateSavedView,
						SavedViewsMessage.CompletedCreateView({
							requestId: 1,
							result: Result.fail(toLoadFailure('You already have a view named "Errors"')),
						}),
					)
					.expect(role("dialog", { name: "Save view" }))
					.toExist()
					.expect(role("alert"))
					.toExist()
					.expect(nameField)
					.toHaveAttribute("aria-invalid", "true")
					.type(nameField, "Errors 2")
					.expect(role("alert"))
					.toBeAbsent()
			}),
		))

	it("a blank name is never sent", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([], WARNINGS)
				// The dialog refuses to submit: its button is off and the form has no handler.
				s.childEmit(Menu, picked(ITEM.save))
					.type(nameField, "   ")
					.expect(role("button", { name: "Save view" }))
					.toBeDisabled()
					.expectNone()
			}),
		))

	it("renaming opens on the current name and lands the new one in the button", () =>
		expectSteps(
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
		))

	it("an unchanged name closes the rename dialog without a request", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], ERRORS)
				s.childEmit(Menu, picked(ITEM.rename))
					.submit(form)
					.expectNone()
					.expect(role("dialog", { name: "Rename view" }))
					.toBeAbsent()
			}),
		))

	it("sharing toggles at once and is undone when the write is refused, with a toast", () =>
		expectSteps(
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
		))

	it("deleting asks first, then removes the view and returns the button to Views", () =>
		expectSteps(
			Effect.gen(function* () {
				const shared: SavedView = { ...MINE, visibility: "org" }
				const s = yield* mountedWith([shared, MINE_TOO], ERRORS)
				s.childEmit(Menu, picked(ITEM.delete))
					.expect(role("alertdialog", { name: 'Delete "Errors"?' }))
					.toExist()
					.expect(text("It is shared, so it goes away for everyone in the organization."))
					.toExist()
					.click(role("button", { name: "Delete view" }))
					.expectExact(DeleteSavedView.make({ viewId: MINE.id }))
					.resolve(
						DeleteSavedView,
						SavedViewsMessage.CompletedDeleteView({
							viewId: MINE.id,
							result: Result.succeed(undefined),
						}),
					)
					.expect(role("alertdialog"))
					.toBeAbsent()
					.expect(role("button", { name: "Views" }))
					.toExist()
			}),
		))

	it("a refused delete keeps the dialog open with the reason and the view in the button", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], ERRORS)
				s.childEmit(Menu, picked(ITEM.delete))
					.click(role("button", { name: "Delete view" }))
					.resolve(
						DeleteSavedView,
						SavedViewsMessage.CompletedDeleteView({
							viewId: MINE.id,
							result: Result.fail(
								toLoadFailure("Only the owner or an org admin can delete this view"),
							),
						}),
					)
					.expect(role("alertdialog", { name: 'Delete "Errors"?' }))
					.toExist()
					.expect(role("alert"))
					.toExist()
					.expect(role("button", { name: "Errors" }))
					.toExist()
			}),
		))

	it("an update answered after its view was deleted does not bring the view back", () =>
		expectSteps(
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
		))

	it("an update that completes leaves the view the person picked meanwhile", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE, MINE_TOO], ERRORS)
				s.childEmit(Menu, picked(viewItem(MINE.id)))
					.emitted(OPENED_ERRORS)
					.props((props) => ({ ...props, current: { search: CHECKOUT } }))
					.childEmit(Menu, picked(ITEM.update))
					.keepPending(UpdateSavedViewState)
					.childEmit(Menu, picked(viewItem(MINE_TOO.id)))
					.emitted(
						SavedViewsEvents.OpenedView({
							url: "/logs?severities=WARN&timePreset=1h",
							search: WARNINGS,
						}),
					)
					// The page follows the pick to its params.
					.props((props) => ({ ...props, current: { search: WARNINGS } }))
					.resolve(
						UpdateSavedViewState,
						SavedViewsMessage.CompletedUpdateView({
							action: "update",
							viewId: MINE.id,
							sharedBefore: null,
							result: Result.succeed({ ...MINE, state: { search: CHECKOUT } }),
						}),
					)
					.expect(role("button", { name: "Warnings" }))
					.toExist()
			}),
		))

	it("a save in flight keeps its dialog: a close and a second save do nothing until it answers", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE], WARNINGS)
				const first = CreateSavedView.make({
					surface: "logs",
					name: "Warnings",
					state: { search: WARNINGS },
					visibility: "private",
					requestId: 1,
				})
				s.childEmit(Menu, picked(ITEM.save))
					.type(nameField, "Warnings")
					.submit(form)
					.keepPending(first)
					.childEmit(Dialog, "views-form", DialogEvents.RequestedClose())
					.expect(role("dialog", { name: "Save view" }))
					.toExist()
					.childEmit(Menu, picked(ITEM.save))
					// The pending dialog takes no second submit.
					.expect(role("button", { name: "Save view" }))
					.toBeDisabled()
					.expectExact(first)
					.expect(nameField)
					.toHaveValue("Warnings")
					.resolve(
						first,
						SavedViewsMessage.CompletedCreateView({
							requestId: 1,
							result: Result.succeed(MINE_TOO),
						}),
					)
			}),
		))

	it("an answer for an earlier save leaves a later dialog and its pending write alone", () =>
		expectSteps(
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
		))

	it("a delete in flight keeps its dialog until it answers", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* mountedWith([MINE, MINE_TOO], ERRORS)
				s.childEmit(Menu, picked(ITEM.delete))
					.click(role("button", { name: "Delete view" }))
					.keepPending(DeleteSavedView)
					.childEmit(Dialog, "views-delete", DialogEvents.RequestedClose())
					.expect(role("alertdialog", { name: 'Delete "Errors"?' }))
					.toExist()
					.resolve(
						DeleteSavedView,
						SavedViewsMessage.CompletedDeleteView({
							viewId: MINE.id,
							result: Result.succeed(undefined),
						}),
					)
			}),
		))
})
