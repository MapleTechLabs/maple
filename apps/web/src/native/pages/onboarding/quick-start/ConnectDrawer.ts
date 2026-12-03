// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The connect drawer's frame (Effect UI), as `page/onboarding/quick-start-drawer-view`: a wide right
 * sheet holding the picked platform's `/sources/new` flow (`host: "drawer"`), which draws the sheet's
 * header (its mark, title and trail) and its panel (the step) itself.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { CONNECT_DRAWER_ID } from "../../sources/connect/DrawerView"

export type ConnectDrawerOptions<M, R> = Readonly<{
	/** Controlled: the page owns whether the sheet is open; closing animates out first. */
	isOpen: boolean
	/** The close button, Escape or the backdrop. */
	onClose: M
	/** The flow, drawn while the sheet is; the page keeps it alive while it is dismissed. */
	flow: () => View.Input<M, R>
}>

/** Mounted for the visit, so the first open animates in as every later one does. */
export const ConnectDrawerFrame = <M, R>(h: Html.H<M>, options: ConnectDrawerOptions<M, R>) =>
	Dialog(h, {
		key: `${CONNECT_DRAWER_ID}-sheet`,
		props: { id: CONNECT_DRAWER_ID, kind: "sheet", open: options.isOpen, hasTrigger: false },
		onEmit: { RequestedClose: () => options.onClose, RequestedOpen: () => undefined },
		view: (dialog) =>
			DialogPortal(h, dialog, { size: "wide", side: "right", hasDescription: false })?.children(
				options.flow(),
			) ?? h.text(""),
	})
