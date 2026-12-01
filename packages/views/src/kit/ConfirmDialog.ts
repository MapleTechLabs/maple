// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { alertDialogMediaStyles } from "../ui/alert-dialog.styles"
import {
	confirmDialogIconDestructiveStyles,
	confirmDialogMediaDestructiveStyles,
} from "../ui/confirm-dialog.styles"
import { Button } from "./Button"
import { Dialog } from "./Dialog"
import { DialogDescription, DialogFooter, DialogHeader, DialogPortal, DialogTitle } from "./DialogView"
import { Icon } from "./Icon"

// The confirm-before-acting dialog (Effect UI), as `../ui/confirm-dialog`: an alert dialog opened
// from code. The parent owns `open` and the pending state; `onClose` is Escape and Cancel.

/** Rich copy: a string, or runs where the JSX interpolates (a name kept on one line). */
export type RichText<M> = string | View.Children<M, never>

export type ConfirmDialogOptions<M> = Readonly<{
	id: string
	open: boolean
	/** Escape or Cancel; while pending, Cancel is disabled and only Escape asks. */
	onClose: M
	title: RichText<M>
	description?: RichText<M> | undefined
	/** Content between the header and the footer (`children`). */
	children?: View.Children<M, never> | undefined
	confirmLabel: string
	/** `false` drops the warning media block. */
	hasIcon?: boolean | undefined
	cancelLabel?: string | undefined
	tone?: "destructive" | "default" | undefined
	onConfirm: M
	/** An outline button between Cancel and the confirm (a non-destructive choice). */
	secondaryAction?: Readonly<{ label: string; onClick: M }> | undefined
	isPending?: boolean | undefined
	isConfirmDisabled?: boolean | undefined
	className?: string | undefined
	/** Replaces the warning glyph in the media tile. */
	icon?: View.Content<M, never> | undefined
	/** Opened from inside another dialog (Base UI nesting: no second backdrop). */
	isNested?: boolean | undefined
}>

export const ConfirmDialog = <M>(h: Html.H<M>, options: ConfirmDialogOptions<M>) => {
	const tone = options.tone ?? "destructive"
	const isPending = options.isPending ?? false
	const { id } = options
	return Dialog(h, {
		key: id,
		props: { id, kind: "alert-dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { isNested: options.isNested, className: options.className })?.children(
				DialogHeader(h, "alert-dialog").children(
					options.hasIcon !== false &&
						h.div
							.attrs({
								class: cn(
									alertDialogMediaStyles,
									tone === "destructive" && confirmDialogMediaDestructiveStyles,
								),
								"data-slot": "alert-dialog-media",
							})
							.children(
								options.icon ??
									Icon(h, "AlertWarningIcon", {
										className: cn(
											tone === "destructive" && confirmDialogIconDestructiveStyles,
										),
									}),
							),
					DialogTitle(h, "alert-dialog", id).children(options.title),
					options.description !== undefined &&
						DialogDescription(h, "alert-dialog", id).children(options.description),
				),
				options.children !== undefined && h.div.class("px-6 py-2").children(options.children),
				DialogFooter(h, "alert-dialog").children(
					((cancel) => (isPending ? cancel : dialog.close(cancel)))(
						Button(
							h,
							{ variant: "outline", slot: "alert-dialog-cancel", isDisabled: isPending },
							[options.cancelLabel ?? "Cancel"],
						),
					),
					options.secondaryAction !== undefined &&
						Button(h, { variant: "outline", isDisabled: isPending }, [
							options.secondaryAction.label,
						]).on("click", options.secondaryAction.onClick),
					Button(
						h,
						{
							variant: tone === "destructive" ? "destructive" : "default",
							isLoading: isPending,
							isDisabled: isPending || (options.isConfirmDisabled ?? false),
						},
						[options.confirmLabel],
					).on("click", options.onConfirm),
				),
			) ?? h.text(""),
	})
}
