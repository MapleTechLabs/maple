import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	sheetBackdropStyles,
	sheetCloseStyles,
	sheetDescriptionStyles,
	sheetHeaderStyles,
	sheetPopupLeftStyles,
	sheetPopupStyles,
	sheetTitleStyles,
	sheetViewportLeftStyles,
	sheetViewportStyles,
	type SheetSize,
} from "./sheet.styles"
import { Button } from "./Button"
import { Dialog } from "./Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	type DialogParts,
	DialogPortal,
	DialogTitle,
} from "./DialogView"
import { FormDialogForm } from "./FormDialog"
import { Icon } from "./Icon"
import { FocusGuard } from "./presence"
import { styleText } from "./style-text"
// Side sheets (Effect UI), as `../ui/sheet`: the left nav sheet, drawn open by its caller, and the
// right `SidePanelSheet` over the Dialog, sized by content. A sheet whose open state is in the URL
// passes that as `open` and clears it on `onClose`: no step helpers are needed.

// SIDE PANEL SHEET

/**
 * How wide a side panel is, by what it holds: `compact` (28rem) a short form of a few fields,
 * `form` (42rem) a full create or edit form, `wide` (48rem) reading content.
 */
export type SidePanelSize = "compact" | "form" | "wide"

export type SheetOptions<M> = Readonly<{
	id: string
	className?: string | undefined
	title: string
	description: string
	headerClassName?: string | undefined
	/** `data-slot` when a composition renders through the popup (`sidebar`). */
	slot?: string | undefined
	onDismiss: M
}>

/**
 * A left sheet: modal backdrops, the viewport and the dialog popup with its close button. The popup's
 * builder comes back: its children go after the header, and the caller's attributes (`data-slot`,
 * CSS variables) land on it.
 */
export const LeftSheet = <M>(h: Html.H<M>, options: SheetOptions<M>) =>
	h.div
		.attrs({
			"aria-describedby": `${options.id}-description`,
			"aria-labelledby": `${options.id}-title`,
			"aria-modal": "true",
			class: cn(
				sheetPopupStyles,
				sheetPopupLeftStyles,
				// Its caller draws it only while open: it slides in from its edge and leaves at once.
				"pointer-events-auto starting:opacity-0 starting:-translate-x-8 motion-reduce:starting:translate-x-0",
				options.className,
			),
			"data-base-ui-focusable": "",
			"data-open": "",
			"data-slot": options.slot ?? "sheet-popup",
			id: options.id,
			role: "dialog",
			tabindex: "-1",
		})
		.children(
			h.div
				.attrs({ class: cn(sheetHeaderStyles, options.headerClassName), "data-slot": "sheet-header" })
				.children(
					h.h2
						.attrs({
							class: cn(sheetTitleStyles, "font-display tracking-tight"),
							"data-slot": "sheet-title",
							id: `${options.id}-title`,
						})
						.children(options.title),
					h.p
						.attrs({
							class: cn(sheetDescriptionStyles, "font-prose"),
							"data-slot": "sheet-description",
							id: `${options.id}-description`,
						})
						.children(options.description),
				),
		)
		.forward((popup) =>
			h.div.attr("data-base-ui-portal", "").children(
				h.div.attrs({
					"aria-hidden": "true",
					"data-base-ui-inert": "",
					role: "presentation",
					style: styleText({ position: "fixed", inset: "0px", "user-select": "none" }),
				}),
				h.div
					.attrs({
						"aria-hidden": "true",
						class: cn(sheetBackdropStyles),
						"data-base-ui-inert": "",
						"data-open": "",
						"data-slot": "sheet-backdrop",
						role: "presentation",
						style: styleText({ "user-select": "none" }),
					})
					.on("click", options.onDismiss),
				h.div
					.attrs({
						// The viewport covers the backdrop: let taps outside the popup fall through to it.
						class: cn(sheetViewportStyles, sheetViewportLeftStyles, "pointer-events-none"),
						"data-open": "",
						"data-slot": "sheet-viewport",
						role: "presentation",
					})
					.children(
						FocusGuard(h, "inside"),
						popup.children(
							Button(h, { size: "icon", variant: "ghost", className: sheetCloseStyles }, [
								Icon(h, "XmarkIcon"),
							])
								.attrs({ "aria-label": "Close sheet", tabindex: "0" })
								.on("click", options.onDismiss),
						),
						FocusGuard(h, "inside"),
					),
			),
		)

// SIDE PANEL SHEET

const SIDE_PANEL_SIZE = {
	compact: "default",
	form: "form",
	wide: "wide",
} satisfies Record<SidePanelSize, SheetSize>

export type SidePanelSheetOptions<M> = Readonly<{
	id: string
	open: boolean
	/** Escape, the backdrop, the close button and a footer Cancel (`dialog.close`). */
	onClose: M
	title: string
	description?: string | undefined
	/** `form` by default; pick `compact` when the form is a handful of short fields. */
	size?: SidePanelSize | undefined
	/** The scrolling body. */
	body: View.Children<M, never>
	/** The sticky footer (Cancel, then the primary action); `dialog.close` makes Cancel dismiss. */
	footer?: ((dialog: DialogParts) => View.Children<M, never>) | undefined
	/** Makes the panel a `<form>`: Enter in a field or a `type: "submit"` footer button sends this. */
	onSubmit?: M | undefined
}>

/**
 * A full-height panel from the right over the Dialog: title, close, a scrolling body and a sticky
 * footer. Its dim is light and unblurred, so the page it belongs to stays readable.
 */
export const SidePanelSheet = <M>(h: Html.H<M>, options: SidePanelSheetOptions<M>) => {
	const { id } = options
	return Dialog(h, {
		key: id,
		props: { id, kind: "sheet", open: options.open },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) => {
			const content = [
				DialogHeader(h, "sheet").children(
					DialogTitle(h, "sheet", id).children(options.title),
					options.description !== undefined &&
						DialogDescription(h, "sheet", id).children(options.description),
				),
				DialogPanel(h, "sheet", id).children(options.body),
				options.footer !== undefined && DialogFooter(h, "sheet").children(options.footer(dialog)),
			]
			return (
				DialogPortal(h, dialog, {
					side: "right",
					size: SIDE_PANEL_SIZE[options.size ?? "form"],
					scrim: "panel",
					hasDescription: options.description !== undefined,
				})?.children(
					options.onSubmit === undefined
						? content
						: FormDialogForm(h, options.onSubmit).children(content),
				) ?? h.text("")
			)
		},
	})
}
