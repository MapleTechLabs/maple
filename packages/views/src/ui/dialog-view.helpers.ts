import { cn } from "@maple/ui/lib/utils"
import * as AlertDialogStyles from "./alert-dialog.styles"
import * as CommandStyles from "./command.styles"
import * as DialogStyles from "./dialog.styles"
import * as SheetStyles from "./sheet.styles"
import { Option } from "effect"
import { type Kind } from "./dialog.helpers"

// The framework-free part of `./dialog-view`: what Effect UI code takes from it.

// The dialog and sheet DOM: the popup, scrim and portal, plus header, title, description, panel
// and footer parts.

export type SheetSide = "right" | "left" | "top" | "bottom"

/** A sheet's dim: `dialog` blurs and darkens the page, `panel` only dims it lightly. */
export type SheetScrim = "dialog" | "panel"

export type Parts = Readonly<{
	backdrop: string
	viewport: string
	popup: string
	closeButton: Option.Option<string>
	role: "dialog" | "alertdialog"
	isLabelled: boolean
}>

// A dialog is a prose context: its buttons and field labels share the sans face of its title and body.
// Close and Cancel buttons carry their own slot (`dialog-close`, `alert-dialog-cancel`), so match those too.
const proseControls =
	"[&_[data-slot=button]]:font-prose [&_[data-slot$='-close']]:font-prose [&_[data-slot$='-cancel']]:font-prose [&_[data-slot=label]]:font-prose [&_[data-slot=field-label]]:font-prose"

// The popup, backdrop and viewport classes of each dialog kind.
export const partsOf = (
	kind: Kind,
	side: SheetSide,
	className: string | undefined,
	isBottomStick = true,
	size: SheetStyles.SheetSize = "default",
	scrim: SheetScrim = "dialog",
): Parts => {
	switch (kind) {
		case "dialog":
			return {
				backdrop: cn(DialogStyles.dialogBackdropStyles),
				viewport: cn(
					DialogStyles.dialogViewportStyles,
					isBottomStick && DialogStyles.dialogViewportBottomStickStyles,
				),
				popup: cn(
					DialogStyles.dialogPopupStyles,
					isBottomStick && DialogStyles.dialogPopupBottomStickStyles,
					proseControls,
					className,
				),
				closeButton: Option.some(DialogStyles.dialogCloseStyles),
				role: "dialog",
				isLabelled: true,
			}
		case "alert-dialog":
			return {
				backdrop: cn(AlertDialogStyles.alertDialogBackdropStyles),
				viewport: cn(
					AlertDialogStyles.alertDialogViewportStyles,
					AlertDialogStyles.alertDialogViewportBottomStickStyles,
				),
				popup: cn(
					AlertDialogStyles.alertDialogPopupStyles,
					AlertDialogStyles.alertDialogPopupBottomStickStyles,
					proseControls,
					className,
				),
				closeButton: Option.none(),
				role: "alertdialog",
				isLabelled: true,
			}
		case "sheet":
			return {
				backdrop: cn(
					scrim === "panel"
						? SheetStyles.sheetBackdropPanelStyles
						: SheetStyles.sheetBackdropStyles,
				),
				viewport: cn(
					SheetStyles.sheetViewportStyles,
					side === "bottom" && SheetStyles.sheetViewportBottomStyles,
					side === "top" && SheetStyles.sheetViewportTopStyles,
					side === "left" && SheetStyles.sheetViewportLeftStyles,
					side === "right" && SheetStyles.sheetViewportRightStyles,
				),
				popup: cn(
					SheetStyles.sheetPopupStyles,
					side === "bottom" && SheetStyles.sheetPopupBottomStyles,
					side === "top" && SheetStyles.sheetPopupTopStyles,
					side === "left" && SheetStyles.sheetPopupLeftStyles,
					side === "right" && SheetStyles.sheetPopupRightStyles,
					(side === "left" || side === "right") && SheetStyles.sheetSizeStyles[size],
					className,
				),
				closeButton: Option.some(SheetStyles.sheetCloseStyles),
				role: "dialog",
				isLabelled: true,
			}
		case "command-dialog":
			return {
				backdrop: cn(CommandStyles.commandDialogBackdropStyles),
				viewport: cn(CommandStyles.commandDialogViewportStyles),
				popup: cn(CommandStyles.commandDialogPopupStyles, className),
				closeButton: Option.none(),
				role: "dialog",
				isLabelled: false,
			}
	}
}

// CONTENT: `DialogHeader`, `DialogTitle`, ... for the kinds with a title (rendered by the parent).

export type TitledKind = "dialog" | "alert-dialog" | "sheet"

// Titles and descriptions are prose: the page header's sans faces, not the mono UI face.
const titleFace = "font-display tracking-tight"
const descriptionFace = "font-prose"

export const contentStyles = {
	dialog: {
		header: DialogStyles.dialogHeaderStyles,
		title: cn(DialogStyles.dialogTitleStyles, titleFace),
		description: cn(DialogStyles.dialogDescriptionStyles, descriptionFace),
		panel: DialogStyles.dialogPanelStyles,
		footer: DialogStyles.dialogFooterStyles,
		footerDefault: DialogStyles.dialogFooterDefaultStyles,
	},
	"alert-dialog": {
		header: AlertDialogStyles.alertDialogHeaderStyles,
		title: cn(AlertDialogStyles.alertDialogTitleStyles, titleFace),
		description: cn(AlertDialogStyles.alertDialogDescriptionStyles, descriptionFace),
		panel: DialogStyles.dialogPanelStyles,
		footer: AlertDialogStyles.alertDialogFooterStyles,
		footerDefault: AlertDialogStyles.alertDialogFooterDefaultStyles,
	},
	sheet: {
		header: SheetStyles.sheetHeaderStyles,
		title: cn(SheetStyles.sheetTitleStyles, titleFace),
		description: cn(SheetStyles.sheetDescriptionStyles, descriptionFace),
		panel: SheetStyles.sheetPanelStyles,
		footer: SheetStyles.sheetFooterStyles,
		footerDefault: SheetStyles.sheetFooterDefaultStyles,
	},
} as const
