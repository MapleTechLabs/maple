import type { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { descriptionId, popupId, titleId, type Kind } from "./dialog.helpers"
import type { SheetSize } from "./sheet.styles"
import { Button } from "./Button"
import type { Dialog } from "./Dialog"
import { XmarkIcon } from "./control-icons"
import { IconTree } from "./IconTree"
import { FocusGuard, phaseOf, stateAttributes } from "./presence"
import { ScrollArea, TrackScrollbar } from "./ScrollArea"
import { styleText } from "./style-text"
import * as AlertDialogStyles from "./alert-dialog.styles"
import * as CommandStyles from "./command.styles"
import * as DialogStyles from "./dialog.styles"
import * as SheetStyles from "./sheet.styles"
import { Option } from "effect"
// The dialog and sheet DOM (Effect UI), as `../ui/dialog-view`: the portal, scrim and popup drawn
// from a `Dialog`'s parts, plus the header, title, description, panel and footer parts.

// The dialog and sheet DOM: the popup, scrim and portal, plus header, title, description, panel
// and footer parts.

export type SheetSide = "right" | "left" | "top" | "bottom"

/** A sheet's dim: `dialog` blurs and darkens the page, `panel` only dims it lightly. */
export type SheetScrim = "dialog" | "panel"

type Parts = Readonly<{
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
const partsOf = (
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
// Keep the first line clear of the absolutely positioned close button on narrow panels.
const titleFace = "font-display tracking-tight wrap-anywhere in-[[data-has-close]]:pe-8"
const descriptionFace = "font-prose"

const contentStyles = {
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

export type DialogParts = Component.Headless.Parts<typeof Dialog>

export type DialogPortalOptions = Readonly<{
	className?: string | undefined
	side?: SheetSide | undefined
	/** A left or right sheet's width (`SheetSize`): pick by content, never a `max-w-*` class. */
	size?: SheetSize | undefined
	/** A sheet's dim (`dialog` by default); see `SheetScrim`. */
	scrim?: SheetScrim | undefined
	/** `false`: the content renders its own close. */
	showCloseButton?: boolean | undefined
	/** `closeProps={{ className }}`: classes merged onto the close button's own. */
	closeClassName?: string | undefined
	/** Base UI points `aria-describedby` at a description only when one renders. */
	hasDescription?: boolean | undefined
	/** Likewise `aria-labelledby` at a title: a popup with its own chrome renders none. */
	hasTitle?: boolean | undefined
	/** `bottomStickOnMobile={false}`: the dialog stays centred on narrow screens. */
	isBottomStickOnMobile?: boolean | undefined
	/** Open dialogs nested in this one: Base UI fades and scales the parent popup behind them. */
	nestedDialogs?: number | undefined
	/** Opened from inside another dialog: no backdrop of its own, `data-nested` on its parts. */
	isNested?: boolean | undefined
	/** The popup's name when it renders no title (the command palette: "Command palette"). */
	ariaLabel?: string | undefined
}>

const SLOT_PREFIX = (kind: DialogParts["kind"]): string => kind

/**
 * The popup's builder inside the portal, scrim and viewport, or `null` once closed and settled:
 * `DialogPortal(h, dialog, options)?.children(content)` (the close icon comes after the content).
 */
export const DialogPortal = <M>(h: Html.H<M>, dialog: DialogParts, options: DialogPortalOptions = {}) => {
	if (!dialog.isMounted) return null
	const { id, kind } = dialog
	const parts = partsOf(
		kind,
		options.side ?? "right",
		options.className,
		options.isBottomStickOnMobile,
		options.size,
		options.scrim,
	)
	const slot = SLOT_PREFIX(kind)
	const nestedDialogs = options.nestedDialogs ?? 0
	const isNested = options.isNested ?? false
	const state = stateAttributes(phaseOf(dialog.presence))
	const nesting = {
		"data-nested": isNested ? "" : undefined,
		"data-nested-dialog-open": nestedDialogs > 0 ? "" : undefined,
	}
	const isLabelled = parts.isLabelled && options.hasTitle !== false
	const closeButton =
		parts.closeButton._tag === "Some" && options.showCloseButton !== false
			? dialog.close(
					Button(
						h,
						{
							className: cn(parts.closeButton.value, options.closeClassName),
							size: "icon",
							variant: "ghost",
						},
						[IconTree(h, XmarkIcon, "XmarkIcon")],
					).attrs({ "aria-label": "Close", tabindex: "0" }),
				)
			: null
	return h.div
		.attrs({
			"aria-describedby":
				isLabelled && options.hasDescription !== false ? descriptionId(id) : undefined,
			"aria-labelledby": isLabelled ? titleId(id) : undefined,
			"aria-label": options.ariaLabel,
			"aria-modal": "true",
			class: parts.popup,
			"data-has-close": closeButton === null ? undefined : "",
			"data-base-ui-focusable": "",
			...state,
			...nesting,
			"data-slot": `${slot}-popup`,
			id: popupId(id),
			role: parts.role,
			style: styleText({ "--nested-dialogs": String(nestedDialogs) }),
			tabindex: "-1",
		})
		.forward((popup) =>
			dialog.portal(h.div.key(`${id}-portal`)).children(
				h.div.attrs({
					"aria-hidden": "true",
					"data-base-ui-inert": "",
					role: "presentation",
					style: styleText({ position: "fixed", inset: "0px", userSelect: "none" }),
				}),
				!isNested &&
					h.div.attrs({
						"aria-hidden": "true",
						"data-base-ui-inert": "",
						class: parts.backdrop,
						...state,
						"data-slot": `${slot}-backdrop`,
						role: "presentation",
						style: styleText({ userSelect: "none" }),
					}),
				h.div
					.attrs({
						"aria-hidden": nestedDialogs > 0 ? "true" : undefined,
						class: parts.viewport,
						...state,
						...nesting,
						"data-slot": `${slot}-viewport`,
						role: "presentation",
					})
					.children(
						FocusGuard(h, "inside").attr("data-base-ui-inert", ""),
						popup.children(closeButton),
						FocusGuard(h, "inside").attr("data-base-ui-inert", ""),
					),
			),
		)
}

// CONTENT: `DialogHeader`, `DialogTitle`, ... for the kinds with a title.

export const DialogHeader = <M>(h: Html.H<M>, kind: TitledKind, className?: string) =>
	h.div.attrs({ class: cn(contentStyles[kind].header, className), "data-slot": `${kind}-header` })

/** The title: the caller adds its text (runs where the JSX interpolates). */
export const DialogTitle = <M>(h: Html.H<M>, kind: TitledKind, id: string, className?: string) =>
	h.h2.attrs({
		class: cn(contentStyles[kind].title, className),
		"data-slot": `${kind}-title`,
		id: titleId(id),
	})

export const DialogDescription = <M>(h: Html.H<M>, kind: TitledKind, id: string, className?: string) =>
	h.p.attrs({
		class: cn(contentStyles[kind].description, className),
		"data-slot": `${kind}-description`,
		id: descriptionId(id),
	})

export type DialogPanelOptions = Readonly<{
	className?: string | undefined
	/** Sizes and shows the scrollbar and the fades on the viewport (`TrackScrollbar`). */
	isMeasured?: boolean | undefined
}>

/** `DialogPanel` / `SheetPanel`: the scrolling body, inside a fading ScrollArea. */
export const DialogPanel = <M>(
	h: Html.H<M>,
	kind: "dialog" | "sheet",
	id: string,
	options: DialogPanelOptions = {},
) =>
	h.div
		.attrs({ class: cn(contentStyles[kind].panel, options.className), "data-slot": `${kind}-panel` })
		.forward((panel) => {
			const isMeasured = options.isMeasured === true
			const viewport = ScrollArea(h, {
				idPrefix: `${id}-panel`,
				scrollFade: true,
				hasMeasuredScrollbar: isMeasured,
			})
			return (isMeasured ? viewport.onMount(TrackScrollbar()) : viewport).children(panel)
		})

export const DialogFooter = <M>(h: Html.H<M>, kind: TitledKind, className?: string) =>
	h.div.attrs({
		class: cn(contentStyles[kind].footer, contentStyles[kind].footerDefault, className),
		"data-slot": `${kind}-footer`,
	})

/** A footer's leading hint: prose face, takes the width the actions leave so it wraps late. */
export const DialogFooterHint = <M>(h: Html.H<M>, text: string) =>
	h.span
		.class("min-w-0 flex-1 self-center font-prose text-xs text-pretty text-muted-foreground")
		.children(text)
