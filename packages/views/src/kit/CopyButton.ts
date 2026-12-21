import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Effect, Record as Rec, Schema } from "effect"
import { afterCopyStatusHold, CopyStatus } from "./copy-button.helpers"
import {
	copyButtonStatusStyles,
	copyButtonStyles,
	copyIndicatorCheckDrawStyles,
	copyIndicatorCopiedStyles,
	copyIndicatorErrorStyles,
	copyIndicatorFullStrengthStyles,
	copyIndicatorLayerActiveStyles,
	copyIndicatorLayerStyles,
	copyIndicatorStyles,
	copyLabelActiveStyles,
	copyLabelLayerStyles,
	copyLabelStyles,
} from "./copy-button.styles"
import { ICON_TREES, type IconName } from "./icons.generated"
import { Button } from "./Button"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
import { tooltipTrigger } from "./TooltipTrigger"

// The copy button (Effect UI), drawn as `../ui/copy-button` draws it. `CopyButtonView` is the
// stateless face for a parent that owns the status; `CopyButton` owns it: a click writes the
// clipboard, holds `copied`/`error` for 2s, then reads idle. A newer copy drops an older hold.

export { CopyStatus } from "./copy-button.helpers"

const CHECK_PATH = "M4.5 12.5L9.5 17.5L19.5 6.5"

const GlyphSvg = <M>(h: Html.H<M>, size: string) =>
	h.svg.attrs({
		xmlns: "http://www.w3.org/2000/svg",
		viewBox: "0 0 24 24",
		width: size,
		height: size,
		fill: "none",
		"aria-hidden": "true",
		class: copyIndicatorFullStrengthStyles,
	})

const StrokePath = <M>(h: Html.H<M>, d: string) =>
	h.path.attrs({ d, stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "square" })

export type CopyIndicatorOptions = Readonly<{
	status: CopyStatus
	iconSize?: number | undefined
	className?: string | undefined
	idleIcon?: IconName | undefined
}>

/** Idle glyph, a self-drawing check and an X, stacked in one grid cell. */
export const CopyIndicator = <M>(h: Html.H<M>, options: CopyIndicatorOptions) => {
	const iconSize = options.iconSize ?? 14
	const size = String(iconSize)
	return h.span
		.attrs({
			"aria-hidden": "true",
			"data-copy-status": options.status,
			class: cn(copyIndicatorStyles, options.className),
			style: styleText({ height: `${iconSize}px`, width: `${iconSize}px` }),
		})
		.children(
			h.span
				.class(cn(copyIndicatorLayerStyles, copyIndicatorLayerActiveStyles.idle))
				.children(Icon(h, options.idleIcon ?? "CopyIcon", { size: iconSize })),
			h.span
				.class(
					cn(
						copyIndicatorLayerStyles,
						copyIndicatorLayerActiveStyles.copied,
						copyIndicatorCopiedStyles,
					),
				)
				.children(
					GlyphSvg(h, size).children(
						StrokePath(h, CHECK_PATH).attrs({
							class: copyIndicatorCheckDrawStyles,
							pathLength: "1",
						}),
					),
				),
			h.span
				.class(
					cn(
						copyIndicatorLayerStyles,
						copyIndicatorLayerActiveStyles.error,
						copyIndicatorErrorStyles,
					),
				)
				.children(
					GlyphSvg(h, size).children(StrokePath(h, "M6 6L18 18"), StrokePath(h, "M18 6L6 18")),
				),
		)
}

const ICON_NAMES: ReadonlySet<string> = new Set(Rec.keys(ICON_TREES))
const IconNameSchema = Schema.declare(
	(input: unknown): input is IconName => typeof input === "string" && ICON_NAMES.has(input),
)

const CopyButtonVariant = Schema.Literals(["default", "secondary", "outline", "ghost"])
const CopyButtonSize = Schema.Literals(["xs", "sm", "default", "icon-2xs", "icon-xs", "icon-sm", "icon"])

/** How the button looks, apart from its status: the options of `../ui/copy-button`'s `copyButton`. */
const CopyButtonLook = {
	/** Human name for the thing copied: drives `aria-label`. */
	label: Schema.String,
	/** Turns the animated text label on. */
	idleLabel: Schema.optional(Schema.String),
	/** The resting glyph (`CopyIcon` unless the call site passes one). */
	idleIcon: Schema.optional(IconNameSchema),
	copiedLabel: Schema.optional(Schema.String),
	errorLabel: Schema.optional(Schema.String),
	iconSize: Schema.optional(Schema.Finite),
	variant: Schema.optional(CopyButtonVariant),
	size: Schema.optional(CopyButtonSize),
	/** Keep a filled (`default`) button's own ink; the copy button's muted ink is for ghost ones. */
	keepsFillInk: Schema.optional(Schema.Boolean),
	className: Schema.optional(Schema.String),
	/** `data-slot` when a wrapper renders through it (`tooltip-trigger`). */
	slot: Schema.optional(Schema.String),
}

const CopyButtonLookSchema = Schema.Struct(CopyButtonLook)
export type CopyButtonViewOptions = typeof CopyButtonLookSchema.Type & Readonly<{ status: CopyStatus }>

/** A copy button without a tooltip, for a parent that owns the copy status: chain `.on("click", message)`. */
export const CopyButtonView = <M>(h: Html.H<M>, options: CopyButtonViewOptions) => {
	const { status } = options
	const copiedLabel = options.copiedLabel ?? "Copied"
	const errorText = options.errorLabel ?? "Couldn't copy"
	// The widest label sets the button's width, so the visible failure stays as short as "Copied".
	const errorLabel = options.errorLabel ?? "Failed"
	const labels: ReadonlyArray<readonly [CopyStatus, string]> =
		options.idleLabel === undefined
			? []
			: [
					["idle", options.idleLabel],
					["copied", copiedLabel],
					["error", errorLabel],
				]
	return Button(
		h,
		{
			variant: options.variant ?? "ghost",
			size: options.size ?? (options.idleLabel === undefined ? "icon-xs" : "sm"),
			className: cn(
				copyButtonStyles,
				(options.keepsFillInk ?? false) &&
					"text-primary-foreground hover:text-primary-foreground active:text-primary-foreground",
				options.className,
			),
			slot: options.slot,
		},
		[
			CopyIndicator(h, { status, iconSize: options.iconSize, idleIcon: options.idleIcon }),
			labels.length > 0 &&
				h.span
					.attrs({ "aria-hidden": "true", class: copyLabelStyles })
					.children(
						Arr.map(labels, ([key, text]) =>
							h.span.class(cn(copyLabelLayerStyles, copyLabelActiveStyles[key])).children(text),
						),
					),
			h.span
				.attrs({ role: "status", "aria-live": "polite", class: copyButtonStatusStyles })
				.children(status === "copied" ? copiedLabel : status === "error" ? errorText : ""),
		],
	).attrs({ "aria-label": `Copy ${options.label}`, "data-copy-status": status })
}

export const CopyButtonProps = Schema.Struct({
	...CopyButtonLook,
	value: Schema.String,
	/** A tooltip that follows the status: "Copy <label>", then "Copied" or "Couldn't copy". */
	hasTooltip: Schema.optional(Schema.Boolean),
})
export type CopyButtonProps = typeof CopyButtonProps.Type

export const CopyButtonModel = Schema.Struct({ status: CopyStatus, generation: Schema.Finite })
export type CopyButtonModel = typeof CopyButtonModel.Type

export const CopyButtonMessage = UiSchema.TaggedEnum({
	ClickedCopy: {},
	SucceededWriteClipboard: { generation: Schema.Finite },
	FailedWriteClipboard: { generation: Schema.Finite },
	CompletedWaitCopyStatus: { generation: Schema.Finite },
})
export type CopyButtonMessage = typeof CopyButtonMessage.Type

/** What a finished copy tells the parent (a page toasts on it). */
export const CopyButtonEvents = UiSchema.TaggedEnum({ Copied: {}, FailedCopy: {} })

/** Writes the clipboard; a refused write is `FailedWriteClipboard`. */
export const WriteClipboard = Command.make(
	"WriteClipboard",
	{ args: { text: Schema.String, generation: Schema.Finite } },
	({ text, generation }) =>
		Effect.map(writeClipboard(text), (ok) =>
			ok
				? CopyButtonMessage.SucceededWriteClipboard({ generation })
				: CopyButtonMessage.FailedWriteClipboard({ generation }),
		),
)

/** Holds a finished copy's status for 2s. */
export const WaitCopyStatus = Command.make(
	"WaitCopyStatus",
	{ args: { generation: Schema.Finite } },
	({ generation }) => afterCopyStatusHold(CopyButtonMessage.CompletedWaitCopyStatus({ generation })),
)

const CopyButtonDef = Html.component({
	name: "CopyButton",
	props: CopyButtonProps,
	model: CopyButtonModel,
	message: CopyButtonMessage,
	events: CopyButtonEvents,
})

/** The copy button that owns its status: `CopyButton(h, { props: { value, label } })`. */
export const CopyButton = CopyButtonDef.make({
	init: () => ({ status: "idle", generation: 0 }),
	update: {
		ClickedCopy: ($) => {
			const generation = Num.increment($.model.generation)
			return $.props.value === ""
				? $.evolve({ generation, status: "error" }).run(WaitCopyStatus.make({ generation }))
				: $.evolve({ generation }).run(WriteClipboard.make({ text: $.props.value, generation }))
		},
		// A result shows only when it is the latest copy's; its hold starts with it.
		SucceededWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "copied" })
						.run(WaitCopyStatus.make({ generation }))
						.emit(CopyButtonEvents.Copied())
				: $.model,
		FailedWriteClipboard: ($, { generation }) =>
			generation === $.model.generation
				? $.evolve({ status: "error" })
						.run(WaitCopyStatus.make({ generation }))
						.emit(CopyButtonEvents.FailedCopy())
				: $.model,
		CompletedWaitCopyStatus: ($, { generation }) =>
			generation === $.model.generation ? $.evolve({ status: "idle" }) : $.model,
	},
	view: (h, model) => {
		const button = CopyButtonView(h, { ...h.props, status: model.status }).on(
			"click",
			CopyButtonMessage.ClickedCopy(),
		)
		return h.props.hasTooltip === true
			? button.attrs({
					"data-base-ui-tooltip-trigger": "",
					...tooltipTrigger(
						model.status === "copied"
							? "Copied"
							: model.status === "error"
								? "Couldn't copy"
								: `Copy ${h.props.label}`,
					),
				})
			: button
	},
})
