import { cn } from "@maple/ui/lib/utils"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { chartEmpty } from "@maple/views/ui/chart-state"
import { panel, panelHeader } from "@maple/views/ui/panel"
import { vstackClass } from "@maple/views/ui/stack"

// The card a chart sits in: an optional header (title, legend, scope) over the plot area.

/** Every infra detail chart plots at this height, so a grid of them never staggers. */
export const CHART_HEIGHT = 200

export type ChartCardOptions<M = never> = Readonly<{
	/** Omit for a chart that renders its own header. */
	title?: Html | string | undefined
	description?: Html | string | undefined
	legend?: Html | undefined
	scope?: Html | undefined
	/** Drops the border, for a chart that is a section of an already divided page. */
	bare?: boolean | undefined
	className?: string | undefined
	/** Props on the frame (an `aria-label`). */
	attributes?: ReadonlyArray<Attribute<M>> | undefined
}>

const header = <M>(h: HtmlBuilder<M>, options: ChartCardOptions<M>): Html | null => {
	const title = options.title
	if (title === undefined) return null
	return panelHeader(h, {
		title,
		scope: options.scope,
		action: options.legend,
		divided: false,
		className: cn("px-3 pt-2.5", options.bare === true && "px-0 pt-0"),
		description: options.description,
	})
}

export const chartCard = <M>(
	h: HtmlBuilder<M>,
	options: ChartCardOptions<M>,
	children: ReadonlyArray<Html>,
): Html => {
	const head = header(h, options)
	const content = [...(head === null ? [] : [head]), ...children]
	return options.bare === true
		? h.section([h.Class(cn(vstackClass({ shrink: true }), options.className))], content)
		: panel(h, { className: options.className, attributes: options.attributes }, content)
}

/** A centred message filling the card's plot area. */
export const chartCardMessage = <M>(h: HtmlBuilder<M>, message: string): Html =>
	chartEmpty(h, { height: CHART_HEIGHT }, [message])
