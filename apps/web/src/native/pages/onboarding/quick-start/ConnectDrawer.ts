// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The connect drawer's frame (Effect UI), as `page/onboarding/quick-start-drawer-view`: a wide right
 * sheet with the flow's title and trail on top and its step below. The body is a `page` container, so
 * the flow lays out as on `/sources/new` at this width (its rail stacks). The flow itself (`header`,
 * `body`) is the caller's: the native `/sources/new` page with `host: "drawer"` once it lands.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogHeader, DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { VStack } from "@maple/views/kit/Stack"
import { DRAWER_ID } from "../../../../page/onboarding/quick-start-drawer"

export type ConnectDrawerOptions<M, R> = Readonly<{
	/** Controlled: the page owns whether the sheet is open; closing animates out first. */
	isOpen: boolean
	/** The close button, Escape or the backdrop. */
	onClose: M
	/** The flow's header: its mark, title (`titleId(DRAWER_ID)`) and trail. */
	header: View.Input<M, R>
	/** The flow's current step. */
	body: View.Input<M, R>
}>

export const ConnectDrawerFrame = <M, R>(h: Html.H<M>, options: ConnectDrawerOptions<M, R>) =>
	Dialog(h, {
		key: `${DRAWER_ID}-sheet`,
		props: { id: DRAWER_ID, kind: "sheet", open: options.isOpen, hasTrigger: false },
		onEmit: { RequestedClose: () => options.onClose, RequestedOpen: () => undefined },
		view: (dialog) =>
			DialogPortal(h, dialog, { size: "wide", side: "right", hasDescription: false })?.children(
				DialogHeader(h, "sheet", "pr-14").children(options.header),
				// Full height, so a short step's footer still sits on the sheet's bottom edge.
				DialogPanel(h, "sheet", DRAWER_ID, { className: "flex min-h-full flex-col" }).children(
					VStack(h, { grow: true, className: "@container/page" })
						.attr("data-connect-flow-scroll", "")
						.children(options.body),
				),
			) ?? h.text(""),
	})
