import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { truncatedTextMonoStyles, truncatedTextStyles } from "./truncated-text.styles"
import { tooltipTrigger } from "./TooltipTrigger"
// `TruncatedText` (Effect UI): one line of text cut with an ellipsis, the full text as its
// tooltip, as `../ui/truncated-text`. It holds `text` unless the caller passes `children`.
/** Single-line text that ellipsizes; `tooltip: "overflow"` shows the app tooltip only while cut. */

// One line of text cut with an ellipsis, the full text as its tooltip.

export interface TruncatedTextOptions {
	readonly text: string
	readonly mono?: boolean
	/** `"overflow"`: the full value in a tooltip, only while it is cut off. */
	readonly tooltip?: "title" | "overflow" | "none"
	readonly className?: string
}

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
