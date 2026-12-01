// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	type StatFigureSize,
	statFigureBlockStyles,
	statFigureCaptionStyles,
	statFigureLabelStyles,
	statFigureStyles,
	statFigureUnitSizeStyles,
	statFigureUnitStyles,
	statFigureValueDisplayStyles,
	statFigureValueMonoStyles,
	statFigureValueSizeStyles,
	statFigureValueStyles,
} from "../ui/stat-figure.styles"

// `StatFigure` (Effect UI): a headline number with a muted unit, as `../ui/stat-figure`. With a
// `label` or `caption` it is a whole KPI: label above, the value, the caption below.

export type { StatFigureSize } from "../ui/stat-figure.styles"

type Content<M> = View.Content<M> | string

export type StatFigureOptions<M> = Readonly<{
	value: Content<M>
	unit?: Content<M> | undefined
	size?: StatFigureSize | undefined
	/** Mono figures for a machine readout; the default is the display face. */
	mono?: boolean | undefined
	className?: string | undefined
	valueClassName?: string | undefined
	/** The KPI's name, above the value. */
	label?: Content<M> | undefined
	/** One line of context under the value. */
	caption?: Content<M> | undefined
}>

const Figure = <M>(h: Html.H<M>, options: StatFigureOptions<M>, className?: string) => {
	const size = options.size ?? "md"
	return h.span
		.class(cn(statFigureStyles, className))
		.children(
			h.span
				.class(
					cn(
						statFigureValueStyles,
						(options.mono ?? false) ? statFigureValueMonoStyles : statFigureValueDisplayStyles,
						statFigureValueSizeStyles[size],
						options.valueClassName,
					),
				)
				.children(options.value),
			options.unit !== undefined &&
				options.unit !== "" &&
				h.span.class(cn(statFigureUnitStyles, statFigureUnitSizeStyles[size])).children(options.unit),
		)
}

/** The figure alone (a `span`), or the KPI block (a `div`) when it has a label or caption. */
export const StatFigure = <M>(h: Html.H<M>, options: StatFigureOptions<M>) => {
	const { label, caption } = options
	if (label === undefined && caption === undefined) return Figure(h, options, options.className)
	return h.div
		.class(cn(statFigureBlockStyles, options.className))
		.children(
			label !== undefined && h.span.class(statFigureLabelStyles).children(label),
			Figure(h, options),
			caption !== undefined && h.span.class(statFigureCaptionStyles).children(caption),
		)
}
