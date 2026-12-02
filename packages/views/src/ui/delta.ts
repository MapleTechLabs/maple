import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	deltaBadStyles,
	deltaEmptyStyles,
	deltaGoodStyles,
	deltaMutedStyles,
	deltaStyles,
	deltaSuffixStyles,
} from "./delta.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { relativeChange, type DeltaBaseOptions } from "./delta.helpers"
export { relativeChange, type DeltaBaseOptions } from "./delta.helpers"

export interface DeltaOptions extends DeltaBaseOptions {
	readonly suffix?: Html | string
}

export const delta = <M>(h: HtmlBuilder<M>, options: DeltaOptions): Html => {
	const change =
		options.ratio !== undefined
			? options.ratio
			: options.current !== undefined && options.previous !== undefined
				? relativeChange(options.current, options.previous)
				: null
	if (change === null || !Number.isFinite(change)) {
		return h.span([h.Class(cn(deltaEmptyStyles, options.className))], ["–"])
	}
	const flat = Math.abs(change) < (options.flatThreshold ?? 0.001)
	const rose = change > 0
	const good = (options.invert ?? false) ? !rose : rose
	const magnitude = (options.format ?? formatPercent)(Math.abs(change))
	const tone =
		flat || (!good && options.muteWorse === true)
			? deltaMutedStyles
			: good
				? deltaGoodStyles
				: deltaBadStyles
	return h.span(
		[
			h.Class(cn(deltaStyles, tone, options.className)),
			h.Title(
				`${flat ? "Flat" : rose ? "Up" : "Down"} ${magnitude} vs ${options.comparedWith ?? "the previous period"}`,
			),
			h.DataAttribute("slot", "delta"),
		],
		[
			h.span([h.AriaHidden(true)], [flat ? "→" : rose ? "↑" : "↓"]),
			h.span([h.Class("sr-only")], [flat ? "Flat " : rose ? "Up " : "Down "]),
			magnitude,
			...(options.suffix !== undefined && options.suffix !== ""
				? [h.span([h.Class(deltaSuffixStyles)], [options.suffix])]
				: []),
		],
	)
}
