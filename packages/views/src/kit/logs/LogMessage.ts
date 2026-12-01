// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { capForDisplay, headLines, PREVIEW_MAX_CHARS } from "../../lib/display-text"
import type { LogMessage } from "../../ui/logs/log-message"
import { HighlightedCode } from "./HighlightedCode"

// The log detail hero's message (Effect UI), as `../../ui/logs/log-message` draws it: collapsed it
// builds only the preview lines, expanded it scrolls inside a capped box.

export { type LogMessage, logMessageOf } from "../../ui/logs/log-message"

const JSON_PREVIEW_LINES = 6
const TEXT_PREVIEW_LINES = 4

const CHARS = new Intl.NumberFormat("en-US")

/** Says how much of a capped value a view left out. */
export const TruncationNote = <M>(h: Html.H<M>, shown: number, total: number) =>
	h.p
		.class("my-2 text-3xs text-muted-foreground")
		.children(
			`Showing the first ${CHARS.format(shown)} of ${CHARS.format(total)} characters. Copy it to get all of it.`,
		)

/** Highlighted JSON in a `pre`, capped with a note leading it; drawn as siblings, so a tuple. */
export const CappedCode = <M>(h: Html.H<M>, code: string, className: string) => {
	const { shown, omitted } = capForDisplay(code)
	return [
		omitted !== 0 && TruncationNote(h, shown.length, code.length),
		h.pre.class(className).children(HighlightedCode(h, shown, "json")),
	] as const
}

/** The message, clamped to its preview lines until expanded. */
export const LogMessageView = <M>(h: Html.H<M>, message: LogMessage, isExpanded: boolean) => {
	const isClamped = message.isLong && !isExpanded
	const { shown, omitted } = isClamped
		? capForDisplay(
				headLines(message.formatted, (message.isJson ? JSON_PREVIEW_LINES : TEXT_PREVIEW_LINES) + 1),
				PREVIEW_MAX_CHARS,
			)
		: capForDisplay(message.formatted)
	const text = message.isJson
		? h.pre
				.class(
					cn(
						"font-mono text-ui leading-relaxed whitespace-pre-wrap break-words",
						isClamped && "line-clamp-6",
					),
				)
				.children(HighlightedCode(h, shown, "json"))
		: h.p
				.class(
					cn(
						"font-mono text-sm leading-relaxed whitespace-pre-wrap break-words",
						isClamped && "line-clamp-4",
					),
				)
				.children(shown)
	return h.div.class("min-w-0 flex-1").children(
		h.div
			.attrs({
				class: cn("select-text", isExpanded && message.isLong && "max-h-[45vh] overflow-auto"),
				"data-slot": "log-message",
			})
			.children(text),
		!isClamped && omitted !== 0 && TruncationNote(h, shown.length, message.formatted.length),
	)
}
