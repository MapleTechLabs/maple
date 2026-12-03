// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { descriptionId, popupId, titleId } from "../ui/dialog.helpers"
import {
	contentStyles,
	partsOf,
	type SheetScrim,
	type SheetSide,
	type TitledKind,
} from "../ui/dialog-view.helpers"
import type { SheetSize } from "../ui/sheet.styles"
import { Button } from "./Button"
import type { Dialog } from "./Dialog"
import { XmarkIcon } from "../ui/control-icons"
import { IconTree } from "./IconTree"
import { FocusGuard, phaseOf, stateAttributes } from "./presence"
import { ScrollArea, TrackScrollbar } from "./ScrollArea"
import { styleText } from "./style-text"

// The dialog and sheet DOM (Effect UI), as `../ui/dialog-view`: the portal, scrim and popup drawn
// from a `Dialog`'s parts, plus the header, title, description, panel and footer parts.

export type { SheetScrim, SheetSide, TitledKind } from "../ui/dialog-view.helpers"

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
			class: parts.popup,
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
			const viewport = ScrollArea(h, {
				idPrefix: `${id}-panel`,
				scrollFade: true,
				hasMeasuredScrollbar: options.isMeasured === true,
			})
			return (options.isMeasured === true ? viewport.onMount(TrackScrollbar()) : viewport).children(
				panel,
			)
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
