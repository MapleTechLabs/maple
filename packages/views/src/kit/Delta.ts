// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { type DeltaOptions as FoldkitDeltaOptions, relativeChange } from "../ui/delta"
import {
	deltaBadStyles,
	deltaEmptyStyles,
	deltaGoodStyles,
	deltaMutedStyles,
	deltaStyles,
	deltaSuffixStyles,
} from "../ui/delta.styles"

// `Delta` (Effect UI): the change against a previous window, an arrow and a percent, as `../ui/delta`.

export { relativeChange } from "../ui/delta"

export type DeltaOptions<M> = Omit<FoldkitDeltaOptions, "suffix"> &
	Readonly<{ suffix?: View.Content<M> | string | undefined }>

/** The change, toned good or bad (`invert` for metrics where down is good); a dash without a baseline. */
export const Delta = <M>(h: Html.H<M>, options: DeltaOptions<M>) => {
	const change =
		options.ratio !== undefined
			? options.ratio
			: options.current !== undefined && options.previous !== undefined
				? relativeChange(options.current, options.previous)
				: null
	if (change === null || !Number.isFinite(change)) {
		return h.span.class(cn(deltaEmptyStyles, options.className)).children("–")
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
	return h.span
		.attrs({
			class: cn(deltaStyles, tone, options.className),
			title: `${flat ? "Flat" : rose ? "Up" : "Down"} ${magnitude} vs ${options.comparedWith ?? "the previous period"}`,
			"data-slot": "delta",
		})
		.children(
			h.span.attr("aria-hidden", "true").children(flat ? "→" : rose ? "↑" : "↓"),
			h.span.class("sr-only").children(flat ? "Flat " : rose ? "Up " : "Down "),
			magnitude,
			options.suffix !== undefined &&
				options.suffix !== "" &&
				h.span.class(deltaSuffixStyles).children(options.suffix),
		)
}
