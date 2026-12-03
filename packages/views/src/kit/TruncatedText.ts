// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { TruncatedTextOptions } from "../ui/truncated-text.helpers"
import { truncatedTextMonoStyles, truncatedTextStyles } from "../ui/truncated-text.styles"
import { tooltipTrigger } from "./TooltipTrigger"

// `TruncatedText` (Effect UI): one line of text cut with an ellipsis, the full text as its
// tooltip, as `../ui/truncated-text`. It holds `text` unless the caller passes `children`.

export type { TruncatedTextOptions } from "../ui/truncated-text.helpers"

/** Single-line text that ellipsizes; `tooltip: "overflow"` shows the app tooltip only while cut. */
export const TruncatedText = <M>(
	h: Html.H<M>,
	options: TruncatedTextOptions,
	children?: View.Children<M, never>,
) => {
	const tooltip = options.tooltip ?? "title"
	return h.span
		.attrs({
			class: cn(
				truncatedTextStyles,
				(options.mono ?? false) && truncatedTextMonoStyles,
				options.className,
			),
			title: tooltip === "title" ? options.text : undefined,
		})
		.attrs(tooltip === "overflow" ? tooltipTrigger(options.text, { isOverflowOnly: true }) : {})
		.children(children ?? options.text)
}
