// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	formDialogFooterStartStyles,
	formDialogFormStyles,
	formDialogPanelStyles,
} from "../ui/form-dialog.styles"
import { Button } from "./Button"
import type { RichText } from "./ConfirmDialog"
import { Dialog } from "./Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "./DialogView"

// `FormDialog` (Effect UI), as `../ui/form-dialog`: a dialog over a real `<form>`, so Enter in a
// field submits. The parent owns `open` and the pending state; `onClose` is Escape, Cancel, the
// close icon and a press outside.

export type FormDialogOptions<M, R = never> = Readonly<{
	id: string
	open: boolean
	onClose: M
	/** Rich copy (a provider logo before the text). */
	title: RichText<M>
	titleClassName?: string | undefined
	/** Rich copy (a keyboard key inside). */
	description?: RichText<M> | undefined
	onSubmit: M
	submitLabel: string
	cancelLabel?: string | undefined
	isPending?: boolean | undefined
	isSubmitDisabled?: boolean | undefined
	/** `false`: closing does not hand focus back. */
	isReturningFocus?: boolean | undefined
	/** Opened from inside another dialog. */
	isNested?: boolean | undefined
	submitVariant?: "default" | "destructive" | undefined
	footerStart?: View.Content<M, R> | undefined
	className?: string | undefined
	panelClassName?: string | undefined
	/** `stack`: the fields in one column, 12px apart, instead of the panel's own spacing. */
	panelLayout?: "stack" | undefined
	fields: View.Children<M, R>
}>

/** The `<form>` a `FormDialog` body sits in, for a dialog that draws its own header and footer. */
export const FormDialogForm = <M>(h: Html.H<M>, onSubmit: M | undefined) => {
	const form = h.form.class(formDialogFormStyles)
	return onSubmit === undefined ? form : form.on("submit", onSubmit)
}

const STACKED_PANEL = "flex flex-col gap-3 space-y-0"

export const FormDialog = <M, R = never>(h: Html.H<M>, options: FormDialogOptions<M, R>) => {
	const isPending = options.isPending ?? false
	const { id } = options
	return Dialog(h, {
		key: id,
		props: {
			id,
			kind: "dialog",
			open: options.open,
			hasTrigger: false,
			isReturningFocus: options.isReturningFocus,
		},
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				isNested: options.isNested,
				className: options.className,
				hasDescription: options.description !== undefined,
			})?.children(
				// Submit is ignored while pending or invalid, as `FormDialog`'s handler.
				FormDialogForm(
					h,
					isPending || (options.isSubmitDisabled ?? false) ? undefined : options.onSubmit,
				).children(
					DialogHeader(h, "dialog").children(
						DialogTitle(h, "dialog", id, options.titleClassName).children(options.title),
						options.description !== undefined &&
							DialogDescription(h, "dialog", id).children(options.description),
					),
					options.fields.length > 0 &&
						DialogPanel(h, "dialog", id, {
							className: cn(
								formDialogPanelStyles,
								options.panelLayout === "stack" && STACKED_PANEL,
								options.panelClassName,
							),
						}).children(options.fields),
					DialogFooter(h, "dialog").children(
						options.footerStart !== undefined &&
							h.div.class(formDialogFooterStartStyles).children(options.footerStart),
						((cancel) => (isPending ? cancel : dialog.close(cancel)))(
							Button(h, { variant: "outline", isDisabled: isPending }, [
								options.cancelLabel ?? "Cancel",
							]),
						),
						Button(
							h,
							{
								type: "submit",
								variant: options.submitVariant ?? "default",
								isLoading: isPending,
								isDisabled: isPending || (options.isSubmitDisabled ?? false),
							},
							[options.submitLabel],
						),
					),
				),
			) ?? h.text(""),
	})
}
