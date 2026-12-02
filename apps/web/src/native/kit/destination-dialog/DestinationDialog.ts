// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The "Add destination" / "Edit destination" dialog (Effect UI), as `page/alerts/destination`:
 * pick a provider (or a linked chat workspace, or link one in a popup), fill its connection, and
 * save. The opener keys it per opening, holds `open`, and hears `Closed`, `Created` and `Toast`.
 */
import { Component } from "@effect/ui"
import { destinationDataLayers } from "./data"
import { DestinationDialogDef, entryModel } from "./def"
import { destinationWriteLayers } from "./messages"
import { destinationSubscriptions, destinationUpdate } from "./update"
import { DestinationDialogView } from "./view"

export { DestinationDialogEvents, DestinationDialogProps } from "./messages"

/** The dialog's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const destinationDialogImpl: Parameters<typeof DestinationDialogDef.make>[0] = {
	init: ($) => $.set(entryModel($.props)),
	update: destinationUpdate,
	subscriptions: destinationSubscriptions,
	view: (h, model) => DestinationDialogView(h, h.props, model, h.queries),
}

export const DestinationDialogNoDeps = DestinationDialogDef.make(destinationDialogImpl)

export const DestinationDialog = DestinationDialogNoDeps.pipe(
	Component.provide([...destinationDataLayers, ...destinationWriteLayers]),
)
