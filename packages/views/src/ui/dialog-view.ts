import { cn } from "@maple/ui/lib/utils"
import * as AlertDialogStyles from "./alert-dialog.styles"
import * as CommandStyles from "./command.styles"
import * as DialogStyles from "./dialog.styles"
import * as SheetStyles from "./sheet.styles"
import { Option } from "effect"
import { Submodel } from "foldkit"
import {
	type Attribute,
	type ChildAttribute,
	childAttributes,
	type Html,
	type HtmlBuilder,
} from "foldkit/html"
import {
	descriptionId,
	type Kind,
	Message,
	type Model,
	MountDialog,
	popupId,
	titleId,
	triggerId,
} from "./dialog"
import { button } from "./button"
import { XmarkIcon } from "./control-icons"
import { iconNode } from "./icon-node"
import { scrollArea } from "./scroll-area"
import { focusGuard, isMounted, stateAttributes } from "./overlay/transition"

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

/**
 * What the parent places: `trigger` attributes for its own button (absent for a dialog opened
 * from code) and the `portal`, which its Mount moves to `<body>`.
 */
export type RenderInfo = Readonly<{ trigger: ReadonlyArray<ChildAttribute>; portal: Html }>

export type ViewInputs = Readonly<{
	toView: (render: RenderInfo) => Html
	/** The popup's content; spread `close` on the content's Close buttons. */
	toContent: (close: ReadonlyArray<ChildAttribute>) => ReadonlyArray<Html>
	className?: string | undefined
	side?: SheetSide | undefined
	/** A left or right sheet's width (`SheetSize`): pick by content, never a `max-w-*` class. */
	size?: SheetStyles.SheetSize | undefined
	hasTrigger?: boolean | undefined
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
	/** `initialFocus={popupRef}`: focus lands on the popup itself, not its first control. */
	isPopupFocused?: boolean | undefined
	/** `false`: closing does not hand focus back (focus ends on the body). */
	isReturningFocus?: boolean | undefined
	/** The popup's name when it renders no title (the command palette: "Command palette"). */
	ariaLabel?: string | undefined
}>

const slotPrefix = (kind: Kind) => kind

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, ViewInputs>((model, inputs, h) => {
	const parts = partsOf(
		model.kind,
		inputs.side ?? "right",
		inputs.className,
		inputs.isBottomStickOnMobile,
		inputs.size,
		inputs.scrim,
	)
	const slot = slotPrefix(model.kind)
	const isVisible = isMounted(model.isOpen, model.animation)
	const nestedDialogs = inputs.nestedDialogs ?? 0
	const isNested = inputs.isNested ?? false
	const state = stateAttributes(h, model.isOpen, model.animation)
	const nesting = [
		...(isNested ? [h.DataAttribute("nested", "")] : []),
		...(nestedDialogs > 0 ? [h.DataAttribute("nested-dialog-open", "")] : []),
	]
	const trigger = childAttributes([
		...(isVisible ? [h.AriaControls(popupId(model.id))] : []),
		h.AriaExpanded(model.isOpen),
		h.AriaHasPopup("dialog"),
		h.DataAttribute("base-ui-click-trigger", ""),
		...(model.isOpen ? [h.DataAttribute("popup-open", "")] : []),
		h.DataAttribute("slot", `${slot}-trigger`),
		h.Id(triggerId(model.id)),
		h.Tabindex(0),
		h.OnClick(Message.ClickedTrigger()),
	])
	const close = childAttributes([h.OnClick(Message.ClickedClose())])
	const closeButton = Option.map(
		Option.filter(parts.closeButton, () => inputs.showCloseButton !== false),
		(className) =>
			button(
				h,
				{
					className: cn(className, inputs.closeClassName),
					size: "icon",
					variant: "ghost",
					attributes: [h.AriaLabel("Close"), h.Tabindex(0), h.OnClick(Message.ClickedClose())],
				},
				[iconNode(h, XmarkIcon, "XmarkIcon")],
			),
	)
	const portal = isVisible
		? h.div(
				[
					h.Key(`${model.id}-portal`),
					h.DataAttribute("base-ui-portal", ""),
					h.Id(`${model.id}-portal`),
					h.OnMount(
						MountDialog({
							id: model.id,
							hasTrigger: inputs.hasTrigger ?? true,
							isPopupFocused: inputs.isPopupFocused ?? false,
							isReturningFocus: inputs.isReturningFocus ?? true,
						}),
					),
					h.OnKeyDownPreventDefault((key) =>
						key === "Escape" ? Option.some(Message.PressedEscape()) : Option.none(),
					),
				],
				[
					h.div([
						h.AriaHidden(true),
						h.DataAttribute("base-ui-inert", ""),
						h.Role("presentation"),
						h.Style({ position: "fixed", inset: "0px", userSelect: "none" }),
					]),
					...(isNested
						? []
						: [
								h.div([
									h.AriaHidden(true),
									h.DataAttribute("base-ui-inert", ""),
									h.Class(parts.backdrop),
									...state,
									h.DataAttribute("slot", `${slot}-backdrop`),
									h.Role("presentation"),
									h.Style({ userSelect: "none" }),
								]),
							]),
					h.div(
						[
							...(nestedDialogs > 0 ? [h.AriaHidden(true)] : []),
							h.Class(parts.viewport),
							...state,
							...nesting,
							h.DataAttribute("slot", `${slot}-viewport`),
							h.Role("presentation"),
						],
						[
							focusGuard(h, "inside", [h.DataAttribute("base-ui-inert", "")]),
							h.div(
								[
									...(parts.isLabelled && inputs.hasTitle !== false
										? [
												...(inputs.hasDescription === false
													? []
													: [h.AriaDescribedBy(descriptionId(model.id))]),
												h.AriaLabelledBy(titleId(model.id)),
											]
										: []),
									...(inputs.ariaLabel === undefined
										? []
										: [h.AriaLabel(inputs.ariaLabel)]),
									h.Class(parts.popup),
									h.DataAttribute("base-ui-focusable", ""),
									...state,
									...nesting,
									h.DataAttribute("slot", `${slot}-popup`),
									h.Id(popupId(model.id)),
									h.Role(parts.role),
									h.Style({ "--nested-dialogs": String(nestedDialogs) }),
									h.Tabindex(-1),
								],
								[...inputs.toContent(close), ...Option.toArray(closeButton)],
							),
							focusGuard(h, "inside", [h.DataAttribute("base-ui-inert", "")]),
						],
					),
				],
			)
		: null
	return inputs.toView({ trigger, portal })
})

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

export const dialogHeader = <M>(
	h: HtmlBuilder<M>,
	kind: TitledKind,
	children: ReadonlyArray<Html>,
	className?: string,
): Html =>
	h.div(
		[h.Class(cn(contentStyles[kind].header, className)), h.DataAttribute("slot", `${kind}-header`)],
		children,
	)

export const dialogTitle = <M>(
	h: HtmlBuilder<M>,
	kind: TitledKind,
	id: string,
	text: string | ReadonlyArray<Html | string>,
	className?: string,
): Html =>
	h.h2(
		[
			h.Class(cn(contentStyles[kind].title, className)),
			h.DataAttribute("slot", `${kind}-title`),
			h.Id(titleId(id)),
		],
		typeof text === "string" ? [text] : text,
	)

/** `text` as runs where the JSX interpolates, so the text nodes split the same. */
export const dialogDescription = <M>(
	h: HtmlBuilder<M>,
	kind: TitledKind,
	id: string,
	text: string | ReadonlyArray<Html | string>,
	className?: string,
): Html =>
	h.p(
		[
			h.Class(cn(contentStyles[kind].description, className)),
			h.DataAttribute("slot", `${kind}-description`),
			h.Id(descriptionId(id)),
		],
		typeof text === "string" ? [text] : text,
	)

/** `DialogPanel` / `SheetPanel`: the scrolling body, inside a fading ScrollArea. */
export const dialogPanel = <M>(
	h: HtmlBuilder<M>,
	kind: "dialog" | "sheet",
	id: string,
	children: ReadonlyArray<Html>,
	className?: string,
	/** A Mount on the ScrollArea viewport (its fades) and the scrollbar it sizes (`trackScrollbar`). */
	measured?: Readonly<{ viewportAttributes: ReadonlyArray<Attribute<M>> }>,
): Html =>
	scrollArea(
		h,
		{
			idPrefix: `${id}-panel`,
			scrollFade: true,
			viewportAttributes: measured?.viewportAttributes,
			hasMeasuredScrollbar: measured !== undefined,
		},
		[
			h.div(
				[h.Class(cn(contentStyles[kind].panel, className)), h.DataAttribute("slot", `${kind}-panel`)],
				children,
			),
		],
	)

export const dialogFooter = <M>(
	h: HtmlBuilder<M>,
	kind: TitledKind,
	children: ReadonlyArray<Html>,
	className?: string,
): Html =>
	h.div(
		[
			h.Class(cn(contentStyles[kind].footer, contentStyles[kind].footerDefault, className)),
			h.DataAttribute("slot", `${kind}-footer`),
		],
		children,
	)

/** A footer's leading hint: prose face, takes the width the actions leave so it wraps late. */
export const dialogFooterHint = <M>(h: HtmlBuilder<M>, text: string): Html =>
	h.span(
		[h.Class("min-w-0 flex-1 self-center font-prose text-xs text-pretty text-muted-foreground")],
		[text],
	)
