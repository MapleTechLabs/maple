import { writeClipboard } from "@maple/ui/lib/clipboard"
import { cn } from "@maple/ui/lib/utils"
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
import { Duration, Effect, Schema, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { modifyFields } from "@maple/views/data/struct"
import { button } from "./button"
import { icon, type IconName } from "./icon"

/**
 * Copy writes the clipboard, holds `copied`/`error` for the timeout,
 * then falls back to `idle`. A newer copy bumps `generation` so an older reset is dropped.
 * TODO(toast): also toast on copy.
 */

export const CopyStatus = Schema.Literals(["idle", "copied", "error"])
export type CopyStatus = typeof CopyStatus.Type

/** How long a finished copy holds its `copied`/`error` status before it reads idle again. */
const COPY_STATUS_HOLD = Duration.millis(2000)

/** `message` once a finished copy's status hold is over: every copy's reset command answers it. */
export const afterCopyStatusHold = <A>(message: A): Effect.Effect<A> =>
	Effect.as(Effect.sleep(COPY_STATUS_HOLD), message)

export const Model = Schema.Struct({ status: CopyStatus, generation: Schema.Finite })
export type Model = typeof Model.Type

export const init = (): Model => ({ status: "idle", generation: 0 })

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedCopy: { text: Schema.String },
	SucceededCopy: { generation: Schema.Finite },
	FailedCopy: { generation: Schema.Finite },
	ElapsedCopyStatus: { generation: Schema.Finite },
})
export type Message = typeof Message.Type

export const WriteClipboard = /* @__PURE__ */ Command.define("WriteClipboard", {
	args: { text: Schema.String, generation: Schema.Finite },
	messages: [Message.SucceededCopy, Message.FailedCopy],
	execute: ({ text, generation }) =>
		Effect.map(writeClipboard(text), (ok) =>
			ok ? Message.SucceededCopy({ generation }) : Message.FailedCopy({ generation }),
		),
})

export const WaitCopyStatus = /* @__PURE__ */ Command.define("WaitCopyStatus", {
	args: { generation: Schema.Finite },
	messages: [Message.ElapsedCopyStatus],
	execute: ({ generation }) => afterCopyStatusHold(Message.ElapsedCopyStatus({ generation })),
})

const settled = (model: Model, generation: number, status: CopyStatus): Update.Return<Model, Message> =>
	generation === model.generation
		? { model: modifyFields(model, { status: () => status }), commands: [WaitCopyStatus({ generation })] }
		: { model }

export const update = (model: Model, message: Message): Update.Return<Model, Message> =>
	Message.match<Update.Return<Model, Message>>(message, {
		ClickedCopy: ({ text }) => {
			const generation = model.generation + 1
			return text === ""
				? settled(modifyFields(model, { generation: () => generation }), generation, "error")
				: {
						model: modifyFields(model, { generation: () => generation }),
						commands: [WriteClipboard({ text, generation })],
					}
		},
		SucceededCopy: ({ generation }) => settled(model, generation, "copied"),
		FailedCopy: ({ generation }) => settled(model, generation, "error"),
		ElapsedCopyStatus: ({ generation }) =>
			generation === model.generation
				? { model: modifyFields(model, { status: () => "idle" }) }
				: { model },
	})

const CHECK_PATH = "M4.5 12.5L9.5 17.5L19.5 6.5"

const glyphSvg = <M>(h: HtmlBuilder<M>, size: string, paths: ReadonlyArray<Html>): Html =>
	h.svg(
		[
			h.Attribute("xmlns", "http://www.w3.org/2000/svg"),
			h.Attribute("viewBox", "0 0 24 24"),
			h.Attribute("width", size),
			h.Attribute("height", size),
			h.Attribute("fill", "none"),
			h.Attribute("aria-hidden", "true"),
			h.Attribute("class", copyIndicatorFullStrengthStyles),
		],
		paths,
	)

const strokePath = <M>(h: HtmlBuilder<M>, d: string, extra: ReadonlyArray<Attribute<M>> = []) =>
	h.path([
		...extra,
		h.Attribute("d", d),
		h.Attribute("stroke", "currentColor"),
		h.Attribute("stroke-width", "2"),
		h.Attribute("stroke-linecap", "square"),
	])

/** Idle glyph, a self-drawing check and an X, stacked in one grid cell. */
export const copyIndicator = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		status: CopyStatus
		iconSize?: number | undefined
		className?: string | undefined
		idleIcon?: IconName | undefined
	}>,
): Html => {
	const iconSize = options.iconSize ?? 14
	const size = String(iconSize)
	return h.span(
		[
			h.AriaHidden(true),
			h.DataAttribute("copy-status", options.status),
			h.Class(cn(copyIndicatorStyles, options.className)),
			h.Style({ height: `${iconSize}px`, width: `${iconSize}px` }),
		],
		[
			h.span(
				[h.Class(cn(copyIndicatorLayerStyles, copyIndicatorLayerActiveStyles.idle))],
				[icon(h, options.idleIcon ?? "CopyIcon", { size: iconSize })],
			),
			h.span(
				[
					h.Class(
						cn(
							copyIndicatorLayerStyles,
							copyIndicatorLayerActiveStyles.copied,
							copyIndicatorCopiedStyles,
						),
					),
				],
				[
					glyphSvg(h, size, [
						strokePath(h, CHECK_PATH, [
							h.Attribute("class", copyIndicatorCheckDrawStyles),
							h.Attribute("pathLength", "1"),
						]),
					]),
				],
			),
			h.span(
				[
					h.Class(
						cn(
							copyIndicatorLayerStyles,
							copyIndicatorLayerActiveStyles.error,
							copyIndicatorErrorStyles,
						),
					),
				],
				[glyphSvg(h, size, [strokePath(h, "M6 6L18 18"), strokePath(h, "M18 6L6 18")])],
			),
		],
	)
}

export type CopyButtonOptions<M> = Readonly<{
	status: CopyStatus
	/** Human name for the thing copied: drives `aria-label`. */
	label: string
	onClick?: M | undefined
	/** Turns the animated text label on. */
	idleLabel?: string | undefined
	/** The resting glyph (`CopyIcon` unless the call site passes one). */
	idleIcon?: IconName | undefined
	copiedLabel?: string | undefined
	errorLabel?: string | undefined
	iconSize?: number | undefined
	variant?: "default" | "secondary" | "outline" | "ghost" | undefined
	size?: "xs" | "sm" | "default" | "icon-2xs" | "icon-xs" | "icon-sm" | "icon" | undefined
	/** Keep a filled (`default`) button's own ink; the copy button's muted ink is for ghost ones. */
	keepsFillInk?: boolean | undefined
	className?: string | undefined
	/** `data-slot` when a wrapper renders through it (`tooltip-trigger`). */
	slot?: string | undefined
	/** Props spread onto the button after its own. */
	attributes?: ReadonlyArray<Attribute<M> | ChildAttribute> | undefined
}>

/** A copy button without a tooltip, for a parent that owns the copy status. */
export const copyButton = <M>(h: HtmlBuilder<M>, options: CopyButtonOptions<M>): Html => {
	const { status } = options
	const copiedLabel = options.copiedLabel ?? "Copied"
	const errorText = options.errorLabel ?? "Couldn't copy"
	const labels: ReadonlyArray<readonly [CopyStatus, string]> =
		options.idleLabel === undefined
			? []
			: [
					["idle", options.idleLabel],
					["copied", copiedLabel],
					["error", options.errorLabel ?? "Couldn't copy"],
				]
	return button(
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
			attributes: [
				h.AriaLabel(`Copy ${options.label}`),
				h.DataAttribute("copy-status", status),
				...(options.onClick === undefined ? [] : [h.OnClick(options.onClick)]),
				...(options.attributes ?? []),
			],
		},
		[
			copyIndicator(h, { status, iconSize: options.iconSize, idleIcon: options.idleIcon }),
			...(labels.length === 0
				? []
				: [
						h.span(
							[h.AriaHidden(true), h.Class(copyLabelStyles)],
							Arr.map(labels, ([key, text]) =>
								h.span(
									[h.Class(cn(copyLabelLayerStyles, copyLabelActiveStyles[key]))],
									[text],
								),
							),
						),
					]),
			h.span(
				[h.Role("status"), h.AriaLive("polite"), h.Class(copyButtonStatusStyles)],
				[status === "copied" ? copiedLabel : status === "error" ? errorText : ""],
			),
		],
	)
}

export type CopyButtonViewConfig<ParentMessage> = Omit<
	CopyButtonOptions<ParentMessage>,
	"status" | "onClick"
> &
	Readonly<{
		model: Model
		toParentMessage: (message: Message) => ParentMessage
		value: string
	}>

/** The copy button as a Submodel view: the click copies `value` and the Model holds the status. */
export const view = <ParentMessage>(
	h: HtmlBuilder<ParentMessage>,
	config: CopyButtonViewConfig<ParentMessage>,
): Html =>
	copyButton(h, {
		...config,
		status: config.model.status,
		onClick: config.toParentMessage(Message.ClickedCopy({ text: config.value })),
	})
