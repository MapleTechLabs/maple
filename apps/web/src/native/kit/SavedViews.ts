// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { CreateSavedViewRequest, SavedViewId, UpdateSavedViewRequest } from "@maple/domain/http"
import {
	SAVED_VIEW_NAME_MAX_LENGTH,
	SavedViewState,
	SavedViewSurface,
	SavedViewVisibility,
} from "@maple/domain/saved-views"
import { LoadFailure, settleTo } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { FieldErrorText } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { ToastType } from "@maple/views/ui/toast.helpers"
import { Array as Arr, Effect, Option, Order, Result, Schema, Stream, String as Str } from "effect"
import {
	type ActiveView,
	activeViewOf,
	Delete,
	Form,
	isFormPending,
	SavedView,
} from "../../page/kit/saved-views/model"
import type { Explorer } from "../../page/kit/saved-views/state"
import { ITEM, viewItem } from "../../page/kit/saved-views/update"
import { MapleInternalApiClient } from "../../platform/api-clients"

// The Views control an explorer embeds (Effect UI), as `page/kit/saved-views`: the toolbar button,
// its menu of views, and the save, rename and delete dialogs. The page hears a picked view
// (`OpenedView`) and a failed menu write (`RequestedToast`).

/** The explorer's `hrefOf`: the URL a stored state opens. */
const HrefOf = Schema.declare(
	(input: unknown): input is (state: SavedViewState) => string => typeof input === "function",
)

export const SavedViewsProps = Schema.Struct({
	/** Prefixes the element ids (`<id>-menu`, `<id>-form`, `<id>-delete`), one per page. */
	id: Schema.String,
	surface: SavedViewSurface,
	/** What saving now would store. */
	current: SavedViewState,
	/** Two states are the same view when their URLs are. */
	hrefOf: HrefOf,
	/** Starts with the menu open (a lab state). */
	initialMenuOpen: Schema.optional(Schema.Boolean),
})
export type SavedViewsProps = typeof SavedViewsProps.Type

export const SavedViewsModel = Schema.Struct({
	/** `null` until the list first answers. */
	views: Schema.NullOr(Schema.Array(SavedView)),
	loadFailure: Schema.NullOr(LoadFailure),
	isLoading: Schema.Boolean,
	/** Bumped by every local change to the list: a read sent before it answers with older rows. */
	revision: Schema.Number,
	/** The view last opened or saved here: it stays the page's view while its params are edited. */
	activeViewId: Schema.NullOr(Schema.String),
	isFormOpen: Schema.Boolean,
	/** Kept while the dialog closes, so its text does not blank. */
	form: Form,
	lastRequestId: Schema.Number,
	isDeleteOpen: Schema.Boolean,
	/** `null` until a delete is first asked for. */
	delete: Schema.NullOr(Delete),
	/** An "Update view" or a share toggle is in flight: one write at a time. */
	isWriting: Schema.Boolean,
	/** The URL `current` was when last read: the view it matched stays the page's as it moves on. */
	currentHref: Schema.String,
})
export type SavedViewsModel = typeof SavedViewsModel.Type

const written = { result: Schema.Result(SavedView, LoadFailure) }
const formWritten = { requestId: Schema.Number, ...written }

export const SavedViewsMessage = UiSchema.TaggedEnum({
	PickedMenuItem: { value: Schema.String },
	ToggledMenuCheckbox: { value: Schema.String },
	/** The button was pressed or focused: the list is read again, a teammate may have shared a view. */
	TouchedTrigger: {},
	/** The page's params now, as their URL. */
	ReadCurrent: { href: Schema.String },
	CompletedFetchViews: {
		revision: Schema.Number,
		result: Schema.Result(Schema.Array(SavedView), LoadFailure),
	},
	ChangedName: { value: Schema.String },
	ToggledShared: {},
	SubmittedForm: {},
	RequestedCloseForm: {},
	CompletedCreateView: formWritten,
	CompletedRenameView: formWritten,
	/** "Update view" or the share toggle; `sharedBefore` is what a refused toggle goes back to. */
	CompletedUpdateView: {
		action: Schema.Literals(["update", "share"]),
		viewId: Schema.String,
		sharedBefore: Schema.NullOr(SavedViewVisibility),
		...written,
	},
	ConfirmedDelete: {},
	RequestedCloseDelete: {},
	CompletedDeleteView: { viewId: Schema.String, result: Schema.Result(Schema.Void, LoadFailure) },
})
export type SavedViewsMessage = typeof SavedViewsMessage.Type

export const SavedViewsEvents = UiSchema.TaggedEnum({
	/** A view was picked: the page goes to its URL. */
	OpenedView: { url: Schema.String, search: Schema.Record(Schema.String, Schema.Json) },
	/** A write from the menu failed, with no dialog open to say so. */
	RequestedToast: { type: ToastType, title: Schema.String, description: Schema.String },
})
export type SavedViewsEvents = typeof SavedViewsEvents.Type

const plain = (view: SavedView): SavedView => ({ ...view })

/** The caller's own views and the ones shared with the org, for one explorer. */
export class FetchSavedViews extends Command.Service<FetchSavedViews>()("savedViews/FetchSavedViews", {
	args: { surface: SavedViewSurface, revision: Schema.Number },
	success: SavedViewsMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ surface, revision }) =>
					client.savedViews.list({ query: { surface } }).pipe(
						Effect.map((response) => Arr.map(response.views, plain)),
						settleTo((result) => SavedViewsMessage.CompletedFetchViews({ revision, result })),
					),
		),
	)
}

export class CreateSavedView extends Command.Service<CreateSavedView>()("savedViews/CreateSavedView", {
	args: {
		surface: SavedViewSurface,
		name: Schema.String,
		state: SavedViewState,
		visibility: SavedViewVisibility,
		requestId: Schema.Number,
	},
	success: SavedViewsMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ surface, name, state, visibility, requestId }) =>
					client.savedViews
						.create({ payload: new CreateSavedViewRequest({ surface, name, state, visibility }) })
						.pipe(
							Effect.map(plain),
							settleTo((result) =>
								SavedViewsMessage.CompletedCreateView({ requestId, result }),
							),
						),
		),
	)
}

export class RenameSavedView extends Command.Service<RenameSavedView>()("savedViews/RenameSavedView", {
	args: { viewId: SavedViewId, name: Schema.String, requestId: Schema.Number },
	success: SavedViewsMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ viewId, name, requestId }) =>
					client.savedViews
						.update({ params: { viewId }, payload: new UpdateSavedViewRequest({ name }) })
						.pipe(
							Effect.map(plain),
							settleTo((result) =>
								SavedViewsMessage.CompletedRenameView({ requestId, result }),
							),
						),
		),
	)
}

/** "Update view": the view's params become the page's current ones. */
export class UpdateSavedViewState extends Command.Service<UpdateSavedViewState>()(
	"savedViews/UpdateSavedViewState",
	{ args: { viewId: SavedViewId, state: SavedViewState }, success: SavedViewsMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ viewId, state }) =>
					client.savedViews
						.update({ params: { viewId }, payload: new UpdateSavedViewRequest({ state }) })
						.pipe(
							Effect.map(plain),
							settleTo((result) =>
								SavedViewsMessage.CompletedUpdateView({
									action: "update",
									viewId,
									sharedBefore: null,
									result,
								}),
							),
						),
		),
	)
}

export class SetSavedViewVisibility extends Command.Service<SetSavedViewVisibility>()(
	"savedViews/SetSavedViewVisibility",
	{ args: { viewId: SavedViewId, visibility: SavedViewVisibility }, success: SavedViewsMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ viewId, visibility }) =>
					client.savedViews
						.update({ params: { viewId }, payload: new UpdateSavedViewRequest({ visibility }) })
						.pipe(
							Effect.map(plain),
							settleTo((result) =>
								SavedViewsMessage.CompletedUpdateView({
									action: "share",
									viewId,
									// The toggle only ever flips, so what was there before is the other value.
									sharedBefore: visibility === "org" ? "private" : "org",
									result,
								}),
							),
						),
		),
	)
}

export class DeleteSavedView extends Command.Service<DeleteSavedView>()("savedViews/DeleteSavedView", {
	args: { viewId: SavedViewId },
	success: SavedViewsMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ viewId }) =>
					client.savedViews
						.delete({ params: { viewId } })
						.pipe(
							settleTo((result) => SavedViewsMessage.CompletedDeleteView({ viewId, result })),
						),
		),
	)
}

type Model = SavedViewsModel
type Cmd =
	| ReturnType<typeof FetchSavedViews.make>
	| ReturnType<typeof CreateSavedView.make>
	| ReturnType<typeof RenameSavedView.make>
	| ReturnType<typeof UpdateSavedViewState.make>
	| ReturnType<typeof SetSavedViewVisibility.make>
	| ReturnType<typeof DeleteSavedView.make>

/** One step of the control: the next Model, the writes it sends, and what the page hears. */
export type SavedViewsStep = Readonly<{
	model: Model
	commands: ReadonlyArray<Cmd>
	event: SavedViewsEvents | null
}>

const stay = (model: Model): SavedViewsStep => ({ model, commands: [], event: null })
const sending = (model: Model, ...commands: ReadonlyArray<Cmd>): SavedViewsStep => ({
	model,
	commands,
	event: null,
})

export const initSavedViews = (currentHref = ""): Model => ({
	views: null,
	loadFailure: null,
	isLoading: true,
	revision: 0,
	activeViewId: null,
	isFormOpen: false,
	form: Form.Editing({ mode: "save", viewId: null, name: "", isShared: false, error: null }),
	lastRequestId: 0,
	isDeleteOpen: false,
	delete: null,
	isWriting: false,
	currentHref,
})

/** The page as the control sees it, from its props. */
export const explorerOf = (props: SavedViewsProps): Explorer => ({
	surface: props.surface,
	current: props.current,
	hrefOf: props.hrefOf,
})

// The API's order: the viewer's own first, then shared ones, each by name.
const listOrder: Order.Order<SavedView> = Order.combine(
	Order.mapInput(Order.Boolean, (view: SavedView) => !view.isOwner),
	Order.mapInput(Order.String, (view: SavedView) => Str.toLowerCase(view.name)),
)

const withView = (model: Model, view: SavedView): Model => ({
	...model,
	revision: model.revision + 1,
	views: Arr.sort([...Arr.filter(model.views ?? [], (other) => other.id !== view.id), view], listOrder),
})

const isListed = (model: Model, viewId: string): boolean =>
	Arr.some(model.views ?? [], (view) => view.id === viewId)

// A write's answer for a view deleted while it was out must not put the view back.
const withWrittenView = (model: Model, view: SavedView): Model =>
	isListed(model, view.id) ? withView(model, view) : model

/** A refused share toggle: its row goes back to what it was, whatever a refresh showed meanwhile. */
const withShareUndone = (model: Model, viewId: string, sharedBefore: SavedViewVisibility): Model => ({
	...model,
	views: Arr.map(model.views ?? [], (view) =>
		view.id === viewId ? { ...view, visibility: sharedBefore } : view,
	),
})

/** The list again, unless a read is already out. */
const refetch = (model: Model, explorer: Explorer): SavedViewsStep =>
	model.isLoading
		? stay(model)
		: sending(
				{ ...model, isLoading: true },
				FetchSavedViews.make({ surface: explorer.surface, revision: model.revision }),
			)

// A write still out keeps its dialog: a second one would race its answer.
const openForm = (model: Model, form: Form): SavedViewsStep =>
	stay(isFormPending(model.form) ? model : { ...model, form, isFormOpen: true })

const opened = (model: Model, view: SavedView, explorer: Explorer): SavedViewsStep => ({
	model: { ...model, activeViewId: view.id },
	commands: [],
	event: SavedViewsEvents.OpenedView({ url: explorer.hrefOf(view.state), search: view.state.search }),
})

const VIEW_PREFIX = viewItem("")

/** A menu pick: a view opens, an action starts. */
export const pickedItem = (model: Model, value: string, explorer: Explorer): SavedViewsStep => {
	const active = activeViewOf(model, explorer)
	if (Str.startsWith(VIEW_PREFIX)(value)) {
		const id = Str.slice(VIEW_PREFIX.length)(value)
		return Option.match(
			Arr.findFirst(model.views ?? [], (view) => view.id === id),
			{ onNone: () => stay(model), onSome: (view) => opened(model, view, explorer) },
		)
	}
	switch (value) {
		case ITEM.save:
		case ITEM.saveAsNew:
			return openForm(
				model,
				Form.Editing({ mode: "save", viewId: null, name: "", isShared: false, error: null }),
			)
		case ITEM.update:
			return active === null || !active.isModified || !active.view.isOwner || model.isWriting
				? stay(model)
				: sending(
						{ ...model, isWriting: true },
						UpdateSavedViewState.make({ viewId: active.view.id, state: explorer.current }),
					)
		case ITEM.discard:
			return active === null ? stay(model) : opened(model, active.view, explorer)
		case ITEM.rename:
			return active === null || !active.view.isOwner
				? stay(model)
				: openForm(
						model,
						Form.Editing({
							mode: "rename",
							viewId: active.view.id,
							name: active.view.name,
							isShared: active.view.visibility === "org",
							error: null,
						}),
					)
		case ITEM.delete:
			return active === null || !active.view.canDelete || model.delete?._tag === "Deleting"
				? stay(model)
				: stay({
						...model,
						delete: Delete.Confirming({ view: active.view, error: null }),
						isDeleteOpen: true,
					})
		case ITEM.retry:
			return refetch(model, explorer)
		default:
			return stay(model)
	}
}

/** The share toggle shows at once; a refused write reads the list again. */
export const toggledShare = (model: Model, explorer: Explorer): SavedViewsStep => {
	const active = activeViewOf(model, explorer)
	if (active === null || !active.view.isOwner || model.isWriting) return stay(model)
	const visibility = active.view.visibility === "org" ? "private" : "org"
	return sending(
		{ ...withView(model, { ...active.view, visibility }), isWriting: true },
		SetSavedViewVisibility.make({ viewId: active.view.id, visibility }),
	)
}

const submitted = (model: Model, explorer: Explorer): SavedViewsStep => {
	const form = model.form
	const name = Str.trim(form.name)
	if (name === "" || name.length > SAVED_VIEW_NAME_MAX_LENGTH || form._tag === "Submitting")
		return stay(model)
	const requestId = model.lastRequestId + 1
	const pending: Model = {
		...model,
		lastRequestId: requestId,
		form: Form.Submitting({
			mode: form.mode,
			viewId: form.viewId,
			name: form.name,
			isShared: form.isShared,
			error: null,
			requestId,
		}),
	}
	if (form.mode === "save") {
		return sending(
			pending,
			CreateSavedView.make({
				surface: explorer.surface,
				name,
				state: explorer.current,
				visibility: form.isShared ? "org" : "private",
				requestId,
			}),
		)
	}
	return Option.match(
		Arr.findFirst(model.views ?? [], (view) => view.id === form.viewId),
		{
			// Deleted elsewhere since the dialog opened: nothing left to rename.
			onNone: () => stay({ ...model, isFormOpen: false }),
			onSome: (view) =>
				view.name === name
					? stay({ ...model, isFormOpen: false })
					: sending(pending, RenameSavedView.make({ viewId: view.id, name, requestId })),
		},
	)
}

/** A write the form was waiting on: the view lands in the list and the dialog closes, or it says why not. */
const settledForm = (
	model: Model,
	requestId: number,
	result: Result.Result<SavedView, { readonly message: string }>,
	isNowActive: boolean,
): Model => {
	const form = model.form
	if (form._tag !== "Submitting" || form.requestId !== requestId) {
		// Not the write this dialog waits on: its view still lands in the list.
		return Result.match(result, {
			onSuccess: (view) => (isNowActive ? withView(model, view) : withWrittenView(model, view)),
			onFailure: () => model,
		})
	}
	const fields = { mode: form.mode, viewId: form.viewId, name: form.name, isShared: form.isShared }
	return Result.match(result, {
		onSuccess: (view) => {
			const settled = { ...model, form: Form.Editing({ ...fields, error: null }) }
			// A new view is added; a renamed one only while it is still listed.
			const next = isNowActive ? withView(settled, view) : withWrittenView(settled, view)
			return { ...(isNowActive ? { ...next, activeViewId: view.id } : next), isFormOpen: false }
		},
		onFailure: (failure) => ({ ...model, form: Form.Editing({ ...fields, error: failure.message }) }),
	})
}

/**
 * The view the old URL was, remembered as the URL moves on (`remembered` in the Foldkit kit): a
 * page entered on a view's URL keeps it as its view once a param is edited.
 */
const readCurrent = (model: Model, href: string, explorer: Explorer): Model => {
	if (href === model.currentHref) return model
	const matchesBefore = (view: SavedView) => explorer.hrefOf(view.state) === model.currentHref
	const views = model.views ?? []
	const opened = Arr.findFirst(views, (view) => view.id === model.activeViewId)
	const before =
		Option.isSome(opened) && matchesBefore(opened.value) ? opened : Arr.findFirst(views, matchesBefore)
	return {
		...model,
		currentHref: href,
		activeViewId: Option.match(before, { onNone: () => model.activeViewId, onSome: (view) => view.id }),
	}
}

/** The control's step for one message, as `page/kit/saved-views/update` steps it. */
export const savedViewsStep = (
	model: Model,
	message: SavedViewsMessage,
	explorer: Explorer,
): SavedViewsStep => {
	switch (message._tag) {
		case "PickedMenuItem":
			return pickedItem(model, message.value, explorer)
		case "ToggledMenuCheckbox":
			return message.value === ITEM.share ? toggledShare(model, explorer) : stay(model)
		case "TouchedTrigger":
			return refetch(model, explorer)
		case "ReadCurrent":
			return stay(readCurrent(model, message.href, explorer))
		case "CompletedFetchViews":
			// Sent before a save, share or delete here: its rows are older than the list on screen.
			return stay(
				message.revision !== model.revision
					? { ...model, isLoading: false }
					: Result.match(message.result, {
							onSuccess: (views) => ({ ...model, views, loadFailure: null, isLoading: false }),
							// A failed refresh keeps the list it had.
							onFailure: (failure) => ({ ...model, loadFailure: failure, isLoading: false }),
						}),
			)
		case "ChangedName":
			return stay(
				isFormPending(model.form)
					? model
					: { ...model, form: { ...model.form, name: message.value, error: null } },
			)
		case "ToggledShared":
			return stay(
				isFormPending(model.form)
					? model
					: { ...model, form: { ...model.form, isShared: !model.form.isShared } },
			)
		case "SubmittedForm":
			return submitted(model, explorer)
		// A dialog stays open while its write is out, so its answer has somewhere to land.
		case "RequestedCloseForm":
			return stay(isFormPending(model.form) ? model : { ...model, isFormOpen: false })
		case "CompletedCreateView":
			return stay(settledForm(model, message.requestId, message.result, true))
		case "CompletedRenameView":
			return stay(settledForm(model, message.requestId, message.result, false))
		case "CompletedUpdateView":
			return Result.match(message.result, {
				// The page's view is left as it is: the person may have picked another while this was out.
				onSuccess: (view) => stay(withWrittenView({ ...model, isWriting: false }, view)),
				onFailure: (failure) => {
					const undone =
						message.sharedBefore === null
							? { ...model, isWriting: false }
							: withShareUndone(
									{ ...model, isWriting: false },
									message.viewId,
									message.sharedBefore,
								)
					// Whatever is out, read again: an earlier read carries an older revision and is dropped.
					return {
						model: { ...undone, isLoading: true },
						commands: [
							FetchSavedViews.make({ surface: explorer.surface, revision: undone.revision }),
						],
						event: SavedViewsEvents.RequestedToast({
							type: "error",
							title:
								message.action === "update"
									? "Couldn't update view"
									: "Couldn't change sharing",
							description: failure.message,
						}),
					}
				},
			})
		case "RequestedCloseDelete":
			return stay(model.delete?._tag === "Deleting" ? model : { ...model, isDeleteOpen: false })
		case "ConfirmedDelete":
			return model.delete?._tag !== "Confirming" || !model.isDeleteOpen
				? stay(model)
				: sending(
						{ ...model, delete: Delete.Deleting({ view: model.delete.view }) },
						DeleteSavedView.make({ viewId: model.delete.view.id }),
					)
		case "CompletedDeleteView": {
			const current = model.delete
			const isAwaited = current?._tag === "Deleting" && current.view.id === message.viewId
			return Result.match(message.result, {
				onSuccess: () => {
					const removed: Model = {
						...model,
						revision: model.revision + 1,
						views: Arr.filter(model.views ?? [], (view) => view.id !== message.viewId),
						activeViewId: model.activeViewId === message.viewId ? null : model.activeViewId,
					}
					return stay(
						isAwaited
							? {
									...removed,
									delete: Delete.Confirming({ view: current.view, error: null }),
									isDeleteOpen: false,
								}
							: removed,
					)
				},
				onFailure: (failure) =>
					stay(
						isAwaited
							? {
									...model,
									delete: Delete.Confirming({ view: current.view, error: failure.message }),
								}
							: model,
					),
			})
		}
	}
}

type H = Html.H<SavedViewsMessage>
type Entry = MenuEntry<SavedViewsMessage>

const SEPARATOR: Entry = { _tag: "Separator" }

/** Someone the member directory no longer names, or could not name right now. */
const UNKNOWN_OWNER = "Member"

const viewEntry =
	(active: ActiveView | null) =>
	(view: SavedView): Entry => ({
		_tag: "Item",
		value: viewItem(view.id),
		label: view.name,
		meta: view.isOwner ? undefined : (view.ownerName ?? UNKNOWN_OWNER),
		isCurrent: active !== null && active.view.id === view.id ? true : undefined,
	})

const group = (
	title: string,
	views: ReadonlyArray<SavedView>,
	active: ActiveView | null,
): ReadonlyArray<Entry> =>
	views.length === 0 ? [] : [{ _tag: "Group", label: title, entries: Arr.map(views, viewEntry(active)) }]

/** What the page's params can become: a new view, or the opened one brought up to date. */
const saveEntries = (active: ActiveView | null, isWriting: boolean): ReadonlyArray<Entry> => {
	if (active === null) return [{ _tag: "Item", value: ITEM.save, label: "Save view…" }]
	if (!active.isModified) return []
	const update: ReadonlyArray<Entry> = active.view.isOwner
		? [{ _tag: "Item", value: ITEM.update, label: "Update view", isDisabled: isWriting }]
		: []
	return [
		...update,
		{ _tag: "Item", value: ITEM.saveAsNew, label: "Save as new…" },
		{ _tag: "Item", value: ITEM.discard, label: "Discard changes" },
	]
}

/** The opened view's own actions: the owner's, and delete for an admin on a shared one. */
const manageEntries = (active: ActiveView | null): ReadonlyArray<Entry> => {
	if (active === null) return []
	const { view } = active
	const owned: ReadonlyArray<Entry> = view.isOwner
		? [
				{ _tag: "Item", value: ITEM.rename, label: "Rename…" },
				{
					_tag: "Checkbox",
					value: ITEM.share,
					label: "Share with organization",
					isChecked: view.visibility === "org",
				},
			]
		: []
	const removal: ReadonlyArray<Entry> = view.canDelete
		? [{ _tag: "Item", value: ITEM.delete, label: "Delete…", variant: "destructive" }]
		: []
	return [...owned, ...removal]
}

const note = (h: H, text: string): Entry => ({
	_tag: "Content",
	content: Typography(h, { size: "xs", tone: "muted", as: "p", className: "max-w-64 px-2 py-2" }).children(
		text,
	),
})

/** The non-empty parts, a separator between each. */
const sections = (parts: ReadonlyArray<ReadonlyArray<Entry>>): ReadonlyArray<Entry> => {
	const present: ReadonlyArray<ReadonlyArray<Entry>> = Arr.filter(parts, (part) => part.length > 0)
	return Arr.flatMap(present, (part, index): ReadonlyArray<Entry> =>
		index === 0 ? part : [SEPARATOR, ...part],
	)
}

const entriesOf = (h: H, model: Model, active: ActiveView | null): ReadonlyArray<Entry> => {
	if (model.views === null) {
		return model.loadFailure === null
			? [note(h, "Loading views…")]
			: [note(h, "Couldn't load views"), { _tag: "Item", value: ITEM.retry, label: "Try again" }]
	}
	const own = Arr.filter(model.views, (view) => view.isOwner)
	const shared = Arr.filter(model.views, (view) => !view.isOwner)
	return sections([
		model.views.length === 0
			? [note(h, "A view keeps this page's filters and time range under a name.")]
			: [...group("Your views", own, active), ...group("Shared", shared, active)],
		saveEntries(active, model.isWriting),
		manageEntries(active),
	])
}

/** The toolbar button: "Views", or the page's view by name, marked once its params were edited. */
const Trigger = (h: H, props: SavedViewsProps, model: Model, active: ActiveView | null) =>
	Menu(h, {
		props: { id: `${props.id}-menu`, align: "end", initialOpen: props.initialMenuOpen },
		onEmit: (event) => {
			switch (event._tag) {
				case "SelectedItem":
					return SavedViewsMessage.PickedMenuItem({ value: event.value })
				case "ToggledCheckbox":
					return SavedViewsMessage.ToggledMenuCheckbox({ value: event.value })
				default:
					return undefined
			}
		},
		view: (menu) =>
			MenuView(h, menu, {
				entries: entriesOf(h, model, active),
				className: "w-auto min-w-56 max-w-80",
				toView: ({ trigger, withTrigger }) =>
					h.div.class("contents").children(
						withTrigger(
							trigger(
								Button(
									h,
									{
										variant: active === null ? "outline" : "secondary",
										size: "sm",
										className: "gap-2",
									},
									[
										Icon(h, "BookmarkIcon", {
											className:
												active === null ? "text-muted-foreground" : "text-primary",
										}),
										Typography(h, { truncate: true, className: "max-w-40" }).children(
											active === null ? "Views" : active.view.name,
										),
										active !== null &&
											active.isModified &&
											Typography(h, { tone: "muted" }).children("Edited"),
										Icon(h, "ChevronDownIcon", { className: "size-3.5" }),
									],
								),
							)
								.on("pointerdown", SavedViewsMessage.TouchedTrigger())
								.on("focus", SavedViewsMessage.TouchedTrigger()),
						),
					),
			}),
	})

const NameField = (h: H, id: string, model: Model) => {
	const fieldId = `${id}-form-name`
	const { error } = model.form
	return VStack(h, { gap: "1.5" }).children(
		Label(h, { className: typographyClass({ size: "xs", tone: "muted" }) })
			.attr("for", fieldId)
			.children("Name"),
		Input(h, { id: fieldId, isDisabled: isFormPending(model.form) })
			.attrs({
				"aria-invalid": error === null ? undefined : "true",
				placeholder: "Checkout errors",
				maxlength: String(SAVED_VIEW_NAME_MAX_LENGTH),
				autocomplete: "off",
			})
			.value(model.form.name)
			.on("input", ({ value }) => SavedViewsMessage.ChangedName({ value })),
		error !== null && FieldErrorText(h).attr("role", "alert").children(error),
	)
}

const ShareField = (h: H, id: string, model: Model) => {
	const inputId = `${id}-form-share`
	return VStack(h, { gap: "1" }).children(
		Label(h, { className: "text-sm font-normal" })
			.attr("id", labelId(inputId))
			.children(
				...Checkbox(h, {
					id: `${inputId}-root`,
					inputId,
					isChecked: model.form.isShared,
					onToggle: SavedViewsMessage.ToggledShared(),
					isDisabled: isFormPending(model.form),
				}),
				"Share with organization",
			),
		Typography(h, { size: "xs", tone: "muted", as: "p", className: "pl-6" }).children(
			"Everyone in the organization can open it. Only you can change it.",
		),
	)
}

const FormView = (h: H, id: string, model: Model) => {
	const isSave = model.form.mode === "save"
	return FormDialog(h, {
		id: `${id}-form`,
		open: model.isFormOpen,
		onClose: SavedViewsMessage.RequestedCloseForm(),
		title: isSave ? "Save view" : "Rename view",
		description: isSave ? "Keeps this page's filters and time range under a name." : undefined,
		className: "sm:max-w-md",
		panelClassName: "space-y-4",
		onSubmit: SavedViewsMessage.SubmittedForm(),
		submitLabel: isSave ? "Save view" : "Rename view",
		isPending: isFormPending(model.form),
		isSubmitDisabled: Str.trim(model.form.name) === "",
		fields: [NameField(h, id, model), isSave && ShareField(h, id, model)],
	})
}

const DeleteView = (h: H, id: string, model: Model) => {
	const target = model.delete?.view ?? null
	const deleteError = model.delete?._tag === "Confirming" ? model.delete.error : null
	return ConfirmDialog(h, {
		id: `${id}-delete`,
		open: model.isDeleteOpen,
		onClose: SavedViewsMessage.RequestedCloseDelete(),
		title: target === null ? "Delete view?" : `Delete "${target.name}"?`,
		description:
			target !== null && target.visibility === "org"
				? "It is shared, so it goes away for everyone in the organization."
				: "This can't be undone.",
		confirmLabel: "Delete view",
		onConfirm: SavedViewsMessage.ConfirmedDelete(),
		isPending: model.delete?._tag === "Deleting",
		children:
			deleteError === null
				? undefined
				: [FieldErrorText(h).attr("role", "alert").children(deleteError)],
	})
}

/** The control as drawn at `model`: the Views button with its menu, and the dialogs it opens. */
export const SavedViewsView = (h: H, props: SavedViewsProps, model: Model) => {
	const active = activeViewOf(model, explorerOf(props))
	return h.div
		.class("contents")
		.children(
			Trigger(h, props, model, active),
			FormView(h, props.id, model),
			DeleteView(h, props.id, model),
		)
}

const SavedViewsDef = Html.component({
	name: "SavedViews",
	props: SavedViewsProps,
	model: SavedViewsModel,
	message: SavedViewsMessage,
	events: SavedViewsEvents,
})

/** The Views button with its menu and the dialogs it opens; the list is read when it mounts. */
export const SavedViewsNoDeps = SavedViewsDef.make({
	init: ($) =>
		$.set(initSavedViews($.props.hrefOf($.props.current))).run(
			FetchSavedViews.make({ surface: $.props.surface, revision: 0 }),
		),
	update: ($, message) => {
		const step = savedViewsStep($.model, message, explorerOf($.props))
		const next = $.set(step.model).run(...step.commands)
		return step.event === null ? next : next.emit(step.event)
	},
	subscriptions: ($) => {
		const href = $.props.hrefOf($.props.current)
		return [
			Subscription.make("saved-views-current", href, (next) =>
				Stream.make(SavedViewsMessage.ReadCurrent({ href: next })),
			),
		]
	},
	view: (h, model) => SavedViewsView(h, h.props, model),
})

export const savedViewsLayers = [
	FetchSavedViews.layer,
	CreateSavedView.layer,
	RenameSavedView.layer,
	UpdateSavedViewState.layer,
	SetSavedViewVisibility.layer,
	DeleteSavedView.layer,
] as const

export const SavedViews = SavedViewsNoDeps.pipe(Component.provide(savedViewsLayers))
