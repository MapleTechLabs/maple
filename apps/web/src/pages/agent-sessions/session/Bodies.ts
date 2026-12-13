// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Captured bodies (messages, payloads): clamped, rendered or raw, with their copy; shared by the popover and transcript. */
import type * as Markdown from "@/kit/markdown-document"
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { prettyJson } from "@maple/views/lib/display-text"
import { CopyButtonView } from "@maple/views/kit/CopyButton"
import { highlightedChildren } from "@maple/views/kit/logs/HighlightedCode"
import { isHighlighterReady } from "@maple/views/lib/highlight"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Effect, Option, Queue, Stream, String as Str } from "effect"
import { MessageResponse } from "../../../kit/MessageResponse"
import { SessionMessage as Msg, type SessionModel } from "./messages"

type H = Html.H<Msg>

/** What a body reads: disclosures, measured clamps, copies and the markdown parses in hand. */
export type BodyHost = Readonly<{
	openRows: SessionModel["openRows"]
	clampedBodies: SessionModel["clampedBodies"]
	payloadCopy: SessionModel["payloadCopy"]
	codeCopy: SessionModel["codeCopy"]
	markdown: (text: string) => Markdown.MarkdownDocument | null
}>

export const hostOf = (
	model: SessionModel,
	markdown: (text: string) => Markdown.MarkdownDocument | null,
): BodyHost => ({
	openRows: model.openRows,
	clampedBodies: model.clampedBodies,
	payloadCopy: model.payloadCopy,
	codeCopy: model.codeCopy,
	markdown,
})

const CLAMP_CLASSES = {
	6: "line-clamp-[6]",
	8: "line-clamp-[8]",
	12: "line-clamp-[12]",
	14: "line-clamp-[14]",
	24: "line-clamp-[24]",
} as const

export type ClampLines = keyof typeof CLAMP_CLASSES
export type ClampedRendering = "text" | "json" | "md"

const PREVIEW_LINES = 72
const PREVIEW_CHARS = 8_000
export const RENDER_LIMIT_CHARS = 200_000

/** The prefix of `text` a clamped body mounts: 72 lines or 8000 characters, whichever ends first. */
export const previewOf = (text: string): string => {
	const limit = Num.ReducerMin.combine(text.length, PREVIEW_CHARS)
	const breaks = Str.split("\n")(Str.slice(0, limit)(text))
	if (breaks.length <= PREVIEW_LINES) return limit === text.length ? text : Str.slice(0, limit)(text)
	return Arr.join(breaks.slice(0, PREVIEW_LINES), "\n")
}

const exceedsLines = (text: string, lines: number): boolean => Str.split("\n")(text).length > lines

/** The first non-blank line, trimmed: a collapsed disclosure's preview. */
export const firstLine = (text: string): string =>
	Option.match(
		Arr.findFirst(Str.split("\n")(text), (line) => Str.trim(line) !== ""),
		{ onNone: () => "", onSome: Str.trim },
	)

/** Presence in `openRows` means "flipped away from the default". */
export const disclosed = (openRows: ReadonlyArray<string>, key: string, byDefault: boolean): boolean =>
	openRows.includes(key) ? !byDefault : byDefault

/** A payload pretty-printed where it parses as a JSON object or array, verbatim otherwise. */
export const jsonPayload = (text: string): Readonly<{ formatted: string; isJson: boolean }> =>
	Option.match(prettyJson(text), {
		onNone: () => ({ formatted: text, isJson: false }),
		onSome: (formatted) => ({ formatted, isJson: true }),
	})

/** A message body's reading: markdown for prose, pretty-printed JSON for a JSON document. */
export const messageBody = (text: string): Readonly<{ rendered: "md" | "json"; formatted: string }> => {
	const payload = jsonPayload(text)
	return { rendered: payload.isJson ? "json" : "md", formatted: payload.formatted }
}

/** The markdown a body under `key` lays out: none when raw, JSON, or past the render limit. */
export const shownMarkdown = (
	openRows: ReadonlyArray<string>,
	key: string,
	text: string,
): ReadonlyArray<string> => {
	if (disclosed(openRows, `${key}:raw`, false) || messageBody(text).rendered !== "md") return []
	const shown = disclosed(openRows, `${key}:text`, false) ? text : previewOf(text)
	return shown.length > RENDER_LIMIT_CHARS ? [] : [shown]
}

/** Whether the body overruns its clamp, on mount and on every resize: markdown and short bodies only. */
const MeasureClamp = Mount.makeStream("MeasureAgentSessionClamp", {}, (element: HTMLElement) =>
	Stream.callback<boolean>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const observer = new ResizeObserver(() =>
					Queue.offerUnsafe(queue, element.scrollHeight > Num.increment(element.clientHeight)),
				)
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.andThen(Effect.never)),
	),
)

export type ClampedBodyOptions = Readonly<{
	text: string
	/** Its expansion and measured overflow live under this key. */
	textKey: string
	rendering?: ClampedRendering | undefined
	isMono?: boolean | undefined
	clampLines?: ClampLines | undefined
	toneClass?: string | undefined
	proseClassName?: string | undefined
}>

/** What a clamped body draws, flat, so `h.lazy` can tell an unchanged body by its arguments. */
const ClampedBodyView = (
	h: H,
	textKey: string,
	shown: string,
	effective: ClampedRendering,
	isExpanded: boolean,
	isKnownClamped: boolean,
	isClamped: boolean,
	clampLines: ClampLines,
	isMono: boolean,
	toneClass: string | undefined,
	proseClassName: string,
	document: Markdown.MarkdownDocument | null,
	copiedCode: string | null,
	// Read by the JSON highlight: a body drawn before the highlighter loaded is drawn again after.
	_isHighlighterReady: boolean,
) => {
	const body =
		effective === "md"
			? [
					MessageResponse(h, document, shown, proseClassName, {
						onCopy: (code) => Msg.ClickedCodeAction({ action: "copy", code, language: "" }),
						onDownload: (code, language) =>
							Msg.ClickedCodeAction({ action: "download", code, language }),
						copiedCode,
					}),
				]
			: effective === "json"
				? highlightedChildren(h, shown, "json")
				: [shown]
	const frame = h.div.class(
		cn(
			effective !== "md" && "whitespace-pre-wrap",
			"break-words",
			isMono
				? "font-mono text-muted-foreground text-xs leading-relaxed"
				: cn(
						"max-w-[70rem] text-foreground text-sm leading-relaxed",
						// Message prose reads in the sans face; JSON stays mono like other code.
						effective === "json" ? "font-mono" : "font-prose",
					),
			toneClass,
			!isExpanded && CLAMP_CLASSES[clampLines],
		),
	)
	return h.div.class("min-w-0").children(
		(isExpanded || isKnownClamped
			? frame
			: frame.onMount(
					MeasureClamp().pipe(
						Mount.map((isOver) => Msg.MeasuredClamp({ key: textKey, isClamped: isOver })),
					),
				)
		).children(body),
		(isClamped || isExpanded) &&
			TextLinkButton(h, { tone: "muted", size: "xs", weight: "medium", className: "mt-1" })
				.attr("aria-expanded", isExpanded ? "true" : "false")
				.on("click", Msg.ToggledRow({ key: textKey }))
				.children(isExpanded ? "Show less" : "Show full"),
	)
}

/**
 * A clamped body whose expansion, measured overflow and markdown parse the host keeps under `textKey`.
 * Built again only when what it shows changes: the page's other messages reuse the last node.
 */
export const ClampedBody = (h: H, host: BodyHost, options: ClampedBodyOptions) => {
	const { text, textKey } = options
	const isExpanded = disclosed(host.openRows, textKey, false)
	const rendering = options.rendering ?? "text"
	const clampLines = options.clampLines ?? 12
	const shown = isExpanded ? text : previewOf(text)
	const isCut = shown.length < text.length
	const effective = rendering !== "text" && shown.length > RENDER_LIMIT_CHARS ? "text" : rendering
	const isKnownClamped = isCut || (effective !== "md" && exceedsLines(shown, clampLines))
	return h.lazy(
		ClampedBodyView,
		textKey,
		shown,
		effective,
		isExpanded,
		isKnownClamped,
		isKnownClamped || host.clampedBodies.includes(textKey),
		clampLines,
		options.isMono === true,
		options.toneClass,
		options.proseClassName ??
			typographyClass({ size: "sm", tone: "foreground", className: "leading-relaxed" }),
		effective === "md" ? host.markdown(shown) : null,
		effective === "md" ? host.codeCopy.code : null,
		isHighlighterReady(),
	)
}

const SEGMENT_CLASS = "font-mono text-3xs uppercase tracking-caption sm:text-3xs"

/** The rendered and raw segments; clicking the pressed one keeps the view. */
export const ViewSwitch = (
	h: H,
	options: Readonly<{ rendered: string; isRaw: boolean; rawKey: string; className?: string | undefined }>,
) =>
	ToggleGroup(h, {
		label: "Body view",
		values: [options.isRaw ? "raw" : "rendered"],
		highlightedIndex: 0,
		onClick: (value) => Msg.PressedBodyView({ key: options.rawKey, isRaw: value === "raw" }),
		onArrow: () => Msg.Ignored(),
		items: [
			{ value: "rendered", label: options.rendered },
			{ value: "raw", label: "raw" },
		],
		variant: "outline",
		size: "xs",
		itemClassName: SEGMENT_CLASS,
		className: cn("shrink-0 self-center", options.className),
	})

export type PayloadCopyOptions = Readonly<{
	key: string
	value: string
	label: string
	className?: string | undefined
	/** The transcript's copies carry a tooltip; the span popover's have none. */
	hasTooltip?: boolean | undefined
	idleLabel?: string | undefined
	iconSize?: number | undefined
	variant?: "outline" | "ghost" | undefined
	size?: "sm" | "icon-xs" | undefined
}>

/** The payload copies share one status, keyed by what was copied. */
export const PayloadCopyButton = (h: H, host: BodyHost, options: PayloadCopyOptions) => {
	const status = host.payloadCopy.key === options.key ? host.payloadCopy.status : "idle"
	const hasTooltip = options.hasTooltip !== false
	const tooltip =
		status === "copied" ? "Copied" : status === "error" ? "Couldn't copy" : `Copy ${options.label}`
	return CopyButtonView(h, {
		status,
		label: options.label,
		className: cn(options.className),
		idleLabel: options.idleLabel,
		iconSize: options.iconSize,
		variant: options.variant,
		size: options.size,
		slot: hasTooltip ? "tooltip-trigger" : undefined,
	})
		.attrs(hasTooltip ? { "data-base-ui-tooltip-trigger": "", ...tooltipTrigger(tooltip) } : {})
		.on("click", Msg.ClickedPayloadCopy({ key: options.key, text: options.value }))
}
