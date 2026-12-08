import { SavedViewResponse } from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/kit/dialog.helpers"
import * as Menu from "@maple/views/kit/menu.helpers"
import { Array as Arr, Option, Schema } from "effect"
import { defineTaggedUnion } from "@maple/views/data/tagged-union"
import type { Explorer } from "./state"

// The Views control an explorer embeds (`/logs`, `/traces`, `/metrics`): its menu, the views it
// lists, and the save, rename and delete dialogs.

/** A view as the API lists it, as plain data. */
export const SavedView = Schema.Struct(SavedViewResponse.fields)

export type SavedView = typeof SavedView.Type

const formFields = {
	mode: Schema.Literals(["save", "rename"]),
	/** The view a rename is for; `null` while saving a new one. */
	viewId: Schema.NullOr(Schema.String),
	name: Schema.String,
	isShared: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
}

/**
 * The save and rename dialog; kept while it closes, so its text does not blank. `Submitting`
 * holds the id its write answers with: any other answer is for a dialog already gone.
 */
export const Form = defineTaggedUnion({
	Editing: formFields,
	Submitting: { ...formFields, requestId: Schema.Number },
})

export type Form = typeof Form.Type

/** The delete dialog's view, kept while it closes; `Deleting` holds the dialog open until it answers. */
export const Delete = defineTaggedUnion({
	Confirming: { view: SavedView, error: Schema.NullOr(Schema.String) },
	Deleting: { view: SavedView },
})

export type Delete = typeof Delete.Type

export const Model = Schema.Struct({
	menu: Menu.Model,
	/** `null` until the list first answers. */
	views: Schema.NullOr(Schema.Array(SavedView)),
	loadFailure: Schema.NullOr(LoadFailure),
	isLoading: Schema.Boolean,
	/** Bumped by every local change to the list: a read sent before it answers with older rows. */
	revision: Schema.Number,
	/** The view last opened or saved here: it stays the page's view while its params are edited. */
	activeViewId: Schema.NullOr(Schema.String),
	formDialog: Dialog.Model,
	form: Form,
	/** The last id handed to a save or rename write. */
	lastRequestId: Schema.Number,
	deleteDialog: Dialog.Model,
	/** `null` until a delete is first asked for. */
	delete: Schema.NullOr(Delete),
	/** An "Update view" or a share toggle is in flight: one write at a time. */
	isWriting: Schema.Boolean,
})

export type Model = typeof Model.Type

/** The page's view: the one its URL matches, else the one it was opened from, since edited. */
export type ActiveView = Readonly<{ view: SavedView; isModified: boolean }>

export const activeViewOf = (
	model: Pick<Model, "views" | "activeViewId">,
	explorer: Explorer,
): ActiveView | null => {
	const views = model.views ?? []
	const currentHref = explorer.hrefOf(explorer.current)
	const matches = (view: SavedView) => explorer.hrefOf(view.state) === currentHref
	const opened = Arr.findFirst(views, (view) => view.id === model.activeViewId)
	// The opened view wins a tie: two views can hold the same params.
	const exact = Option.orElse(Option.filter(opened, matches), () => Arr.findFirst(views, matches))
	return Option.getOrNull(
		Option.orElse(
			Option.map(exact, (view): ActiveView => ({ view, isModified: false })),
			() => Option.map(opened, (view): ActiveView => ({ view, isModified: true })),
		),
	)
}

export const isFormPending = (form: Form): boolean => form._tag === "Submitting"
