import type { Html } from "effect/ui/html"
import { JSON_TOKEN_COLOR, splitErrorText, tokenizeJson, parseErrorBody } from "@maple/ui/lib/error-body"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { capForDisplay, headLines, PREVIEW_MAX_CHARS, memoizeByText } from "../lib/display-text"
import type { CopyStatus } from "./copy-button.helpers"
import { TRUNCATION_NOTE_CLASS, truncationNoteText } from "./logs/log-message.helpers"
import { Alert } from "./Alert"
import { CopyButtonView } from "./CopyButton"
import { Eyebrow } from "./Eyebrow"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
import type { TriggerAttributes } from "./TooltipTrigger"
// `ErrorSection` (Effect UI): the error banner, its highlighted body that copies itself, the "Copy
// as prompt" control and the Show more toggle, as `../ui/error-section` draws them.

// `ErrorSection`: the error banner, its highlighted body that copies itself, the "Copy as
// prompt" control and the Show more toggle.

const COLLAPSED_LINES = 3
const LINE_HEIGHT = 1.625
/** Past this the body is one text node: tokenizing builds a VNode per token. */
const TOKENIZE_MAX_CHARS = 50_000

const parsedErrorBody = memoizeByText(parseErrorBody)

export type ErrorSectionOptions<M> = Readonly<{
	message: string
	/** Banner heading; "Fatal" for fatal-severity logs. */
	title?: string | undefined
	/** `exception.type`, beside the title. */
	badge?: string | undefined
	isExpanded: boolean
	onToggle: M
	bodyStatus: CopyStatus
	onCopyBody: M
	/** The "Copy as prompt" control, when the caller gives one. `trigger`: a live Tooltip's trigger attributes. */
	prompt?:
		| Readonly<{
				status: CopyStatus
				onCopy: M
				tooltipId?: string | undefined
				trigger?: TriggerAttributes | undefined
				/** A live Tooltip's trigger part, applied to the button (`tooltip.trigger(b, id)`). */
				asTrigger?: ((button: PromptButton<M>) => PromptButton<M>) | undefined
		  }>
		| undefined
}>

type PromptButton<M> = ReturnType<typeof CopyButtonView<M>>

/** Says how much of a capped value the view left out: `../ui/logs/log-message`'s note, same words and look. */
const TruncationNote = <M>(h: Html.H<M>, shown: number, total: number) =>
	h.p.class(TRUNCATION_NOTE_CLASS).children(truncationNoteText(shown, total))

export const ErrorSection = <M>(h: Html.H<M>, options: ErrorSectionOptions<M>) => {
	const { message, prompt } = options
	const body = parsedErrorBody(message)
	const isLong = Str.split("\n")(body.full).length > COLLAPSED_LINES || message.length > 160
	const isClamped = isLong && !options.isExpanded
	// Clamped, only the lines that show are built; expanded, a capped head scrolls in its own box.
	const { shown, omitted } = isClamped
		? capForDisplay(headLines(body.full, Num.increment(COLLAPSED_LINES)), PREVIEW_MAX_CHARS)
		: capForDisplay(body.full)
	// The crit alert's frame; `block` drops its icon grid, the banner lays out its own rows.
	return Alert(h, { variant: "crit", role: null, className: "mx-3 my-2 block w-auto" }).children(
		h.div.class("flex min-w-0 items-center gap-2").children(
			Icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-error" }),
			Eyebrow(h, { variant: "label", className: "shrink-0 text-severity-error" }, [
				options.title ?? "Error",
			]),
			options.badge !== undefined &&
				options.badge !== "" &&
				h.span
					.attrs({
						class: "min-w-0 truncate font-mono text-2xs text-foreground-soft",
						title: options.badge,
					})
					.children(options.badge),
			body.format === "json" &&
				h.span
					.attrs({
						class: "flex shrink-0 items-center gap-1 rounded-sm border border-severity-error-a3 px-1 py-px font-mono text-4xs text-severity-error uppercase tracking-caption",
						title: "JSON payload",
					})
					.children(Icon(h, "BracketsCurlyIcon", { size: 9 }), "json"),
			prompt !== undefined &&
				(prompt.asTrigger ?? ((button: PromptButton<M>) => button))(
					CopyButtonView(h, {
						status: prompt.status,
						label: "error as an AI prompt",
						iconSize: 12,
						idleIcon: "SparkleIcon",
						className:
							"ml-auto size-5 shrink-0 rounded-sm text-severity-error hover:bg-severity-error-a2 active:bg-severity-error-a2 hover:text-severity-error active:text-severity-error sm:size-5",
						slot:
							prompt.tooltipId === undefined &&
							prompt.trigger === undefined &&
							prompt.asTrigger === undefined
								? undefined
								: "tooltip-trigger",
					}),
				)
					.attrs(
						prompt.trigger ??
							(prompt.tooltipId === undefined
								? {}
								: { "data-base-ui-tooltip-trigger": "", id: prompt.tooltipId }),
					)
					// The host gives a click only to the innermost handler, so it stops here.
					.on("click", prompt.onCopy),
		),
		h.button
			.attrs({
				"aria-label": "Copy error message",
				class: cn(
					"mt-1.5 block w-full cursor-copy rounded-sm text-left font-mono text-2xs text-foreground-soft leading-relaxed",
					"duration-150 hover:text-foreground active:text-foreground motion-reduce:transition-none",
					"data-[copy-status=copied]:text-severity-info",
				),
				"data-copy-status": options.bodyStatus,
				title: "Click to copy",
				type: "button",
			})
			.on("click", options.onCopyBody)
			.children(
				h.pre
					.attrs({
						class: cn(
							"whitespace-pre-wrap break-words",
							isLong && options.isExpanded && "max-h-[45vh] overflow-auto",
							isClamped &&
								"overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-1.25em),transparent)]",
						),
						style: isClamped
							? styleText({ "max-height": `${Num.multiply(COLLAPSED_LINES, LINE_HEIGHT)}em` })
							: undefined,
					})
					.children(
						shown.length > TOKENIZE_MAX_CHARS
							? shown
							: body.format === "json"
								? Arr.map(tokenizeJson(shown), (token) =>
										h.span
											.attr("style", styleText({ color: JSON_TOKEN_COLOR[token.type] }))
											.children(token.text),
									)
								: Arr.map(splitErrorText(shown), (line) =>
										h.span
											.class(cn("block", line.frame && "text-severity-error"))
											.children(line.text === "" ? " " : line.text),
									),
					),
			),
		omitted !== 0 && !isClamped && TruncationNote(h, shown.length, body.full.length),
		isLong &&
			h.button
				.attrs({
					"aria-expanded": options.isExpanded ? "true" : "false",
					class: "mt-1 rounded-sm text-2xs text-severity-error underline-offset-2 hover:underline active:underline",
					type: "button",
				})
				.on("click", options.onToggle)
				.children(options.isExpanded ? "Show less" : "Show more"),
	)
}
