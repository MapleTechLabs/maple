import { cn } from "@maple/ui/lib/utils"
import {
	formDialogFooterStartStyles,
	formDialogFormStyles,
	formDialogPanelStyles,
} from "./form-dialog.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "./button"
import type * as Dialog from "./dialog"
import * as DialogView from "./dialog-view"

// `FormDialog` over the dialog Submodel: a real `<form>`, so Enter in a field submits. The
// parent owns the Model and the pending state.

export type FormDialogOptions<M> = Readonly<{
	slotId: string
	model: Dialog.Model
	toParentMessage: (message: Dialog.Message) => M
	/** Rich copy (a provider logo before the text) as children. */
	title: string | ReadonlyArray<Html | string>
	titleClassName?: string | undefined
	/** Rich copy (a keyboard key inside) as children. */
	description?: string | ReadonlyArray<Html | string> | undefined
	onSubmit: M
	submitLabel: string
	cancelLabel?: string | undefined
	isPending?: boolean | undefined
	isSubmitDisabled?: boolean | undefined
	/** See `DialogView`'s `isReturningFocus`. */
	isReturningFocus?: boolean | undefined
	/** See `DialogView`'s `isNested`: opened from inside another dialog. */
	isNested?: boolean | undefined
	submitVariant?: "default" | "destructive" | undefined
	footerStart?: Html | undefined
	className?: string | undefined
	panelClassName?: string | undefined
	fields: ReadonlyArray<Html>
}>

/** The `<form>` a `FormDialog` body sits in, for a dialog that draws its own header and footer. */
export const formDialogForm = <M>(
	h: HtmlBuilder<M>,
	onSubmit: M | undefined,
	children: ReadonlyArray<Html>,
): Html =>
	h.form(
		[h.Class(formDialogFormStyles), ...(onSubmit === undefined ? [] : [h.OnSubmit(onSubmit)])],
		children,
	)

export const formDialog = <M>(h: HtmlBuilder<M>, options: FormDialogOptions<M>): Html => {
	const isPending = options.isPending ?? false
	const id = options.model.id
	return h.submodel({
		slotId: options.slotId,
		model: options.model,
		view: DialogView.view,
		toParentMessage: options.toParentMessage,
		viewInputs: {
			hasTrigger: false,
			isReturningFocus: options.isReturningFocus,
			isNested: options.isNested,
			className: options.className,
			hasDescription: options.description !== undefined,
			toView: ({ portal }) => portal ?? h.empty,
			toContent: (close) => [
				h.form(
					[
						h.Class(formDialogFormStyles),
						// Submit is ignored while pending or invalid, as `FormDialog`'s handler.
						...(isPending || (options.isSubmitDisabled ?? false)
							? []
							: [h.OnSubmit(options.onSubmit)]),
					],
					[
						DialogView.dialogHeader(h, "dialog", [
							DialogView.dialogTitle(h, "dialog", id, options.title, options.titleClassName),
							...(options.description === undefined
								? []
								: [DialogView.dialogDescription(h, "dialog", id, options.description)]),
						]),
						...(options.fields.length === 0
							? []
							: [
									DialogView.dialogPanel(
										h,
										"dialog",
										id,
										options.fields,
										cn(formDialogPanelStyles, options.panelClassName),
									),
								]),
						DialogView.dialogFooter(h, "dialog", [
							...(options.footerStart === undefined
								? []
								: [h.div([h.Class(formDialogFooterStartStyles)], [options.footerStart])]),
							button(
								h,
								{
									variant: "outline",
									isDisabled: isPending,
									attributes: isPending ? [] : close,
								},
								[options.cancelLabel ?? "Cancel"],
							),
							button(
								h,
								{
									type: "submit",
									variant: options.submitVariant ?? "default",
									isLoading: isPending,
									isDisabled: isPending || (options.isSubmitDisabled ?? false),
								},
								[options.submitLabel],
							),
						]),
					],
				),
			],
		},
	})
}
