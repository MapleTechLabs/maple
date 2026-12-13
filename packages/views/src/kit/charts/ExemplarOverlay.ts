// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr } from "effect"
import type { PlotGeometry } from "../../charts/chart"
import {
	EXEMPLAR_DOT,
	EXEMPLAR_HIT,
	type ExemplarDot,
	exemplarDotClass,
	exemplarHitClass,
	placedExemplars,
} from "../../charts/exemplar-overlay"
import { Pressable } from "../Pressable"
import { styleText } from "../style-text"
import { tooltipTrigger } from "../TooltipTrigger"

// Exemplars over a time chart (Effect UI), as `../../charts/exemplar-overlay`: one dot per sampled
// trace, a button that sends `onSelect(key)`. Only dots clear of the line show at rest.

export { dotPosition, type ExemplarDot, standsOut } from "../../charts/exemplar-overlay"

export type ExemplarOverlayOptions<M> = Readonly<{
	plot: PlotGeometry
	dots: ReadonlyArray<ExemplarDot>
	onSelect: (key: string) => M
	/** The time the chart's cursor is on, which reveals that bucket's quiet dot. */
	activeMs?: number | undefined
}>

export const ExemplarOverlay = <M>(h: Html.H<M>, options: ExemplarOverlayOptions<M>) =>
	h.div.attrs({ "data-exemplar-overlay": "", class: "pointer-events-none absolute inset-0" }).children(
		Arr.map(
			placedExemplars(options.plot, options.dots, options.activeMs),
			({ dot, left, top, active, shown }) =>
				Pressable(h, {
					label: `Open the trace behind ${dot.title}`,
					className: exemplarHitClass(shown),
				})
					.key(dot.key)
					.attrs({
						"data-chart-overlay": "",
						style: styleText({
							left: `${Num.subtract(left, Num.divideUnsafe(EXEMPLAR_HIT, 2))}px`,
							top: `${Num.subtract(top, Num.divideUnsafe(EXEMPLAR_HIT, 2))}px`,
							width: `${EXEMPLAR_HIT}px`,
							height: `${EXEMPLAR_HIT}px`,
						}),
						...tooltipTrigger("Exemplar", {
							title: dot.title,
							rows: dot.rows,
							footer: "Click to open the trace",
						}),
					})
					.on("click", options.onSelect(dot.key))
					.children(
						h.span.attrs({
							class: exemplarDotClass(active, shown),
							style: styleText({ width: `${EXEMPLAR_DOT}px`, height: `${EXEMPLAR_DOT}px` }),
						}),
					),
		),
	)
