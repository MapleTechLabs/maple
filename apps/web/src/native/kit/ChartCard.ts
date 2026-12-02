// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { CHART_HEIGHT } from "../../page/kit/chart-card"

// The card a chart sits in (Effect UI), as `page/kit/chart-card`: an optional header (title,
// legend, scope) over the plot area. Chain `.attrs({...})` for props on the frame.

export { CHART_HEIGHT } from "../../page/kit/chart-card"

export type ChartCardOptions<M> = Readonly<{
	/** Omit for a chart that renders its own header. */
	title?: View.Input<M> | undefined
	description?: View.Input<M> | undefined
	legend?: View.Input<M> | undefined
	scope?: View.Input<M> | undefined
	/** Drops the border, for a chart that is a section of an already divided page. */
	bare?: boolean | undefined
	className?: string | undefined
}>

const Header = <M>(h: Html.H<M>, options: ChartCardOptions<M>) =>
	options.title === undefined
		? undefined
		: PanelHeader(h, {
				title: options.title,
				scope: options.scope,
				action: options.legend,
				divided: false,
				className: cn("px-3 pt-2.5", options.bare === true && "px-0 pt-0"),
				description: options.description,
			})

export const ChartCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: ChartCardOptions<M>,
	children: C,
) =>
	(options.bare === true
		? h.section.class(cn(vstackClass({ shrink: true }), options.className))
		: Panel(h, { className: options.className })
	).children(Header(h, options), children)

/** A centred message filling the card's plot area. */
export const ChartCardMessage = <M>(h: Html.H<M>, message: string) =>
	ChartEmpty(h, { height: CHART_HEIGHT }, [message])
