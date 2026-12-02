import { cn } from "@maple/ui/lib/utils"
import { truncatedTextMonoStyles, truncatedTextStyles } from "./truncated-text.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { tooltipTrigger } from "./tooltip-host"
import { type TruncatedTextOptions } from "./truncated-text.helpers"
export { type TruncatedTextOptions } from "./truncated-text.helpers"

/** Single-line text that ellipsizes, with the full value as the native tooltip. */
export const truncatedText = <M>(
	h: HtmlBuilder<M>,
	options: TruncatedTextOptions,
	children?: ReadonlyArray<Html | string>,
): Html =>
	h.span(
		[
			h.Class(
				cn(
					truncatedTextStyles,
					(options.mono ?? false) && truncatedTextMonoStyles,
					options.className,
				),
			),
			...((options.tooltip ?? "title") === "title" ? [h.Title(options.text)] : []),
			...(options.tooltip === "overflow"
				? tooltipTrigger(h, options.text, { isOverflowOnly: true })
				: []),
		],
		children ?? [options.text],
	)
