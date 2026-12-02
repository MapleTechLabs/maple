import { cn } from "@maple/ui/lib/utils"
import {
	panelBodyStyles,
	panelDividedStyles,
	panelEdgeStyles,
	panelHeaderActionStyles,
	panelHeaderDividedStyles,
	panelHeaderStyles,
	panelHeaderTitleStackStyles,
	panelHeaderTitleRowStyles,
	panelHeaderUndividedStyles,
	panelPaddingStyles,
	panelStyles,
	panelTitleStyles,
	panelToneStyles,
} from "./panel.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { typographyClass } from "./typography"
import { type PanelTone } from "./panel.helpers"
export { type PanelTone } from "./panel.helpers"

// The flat bordered section frame.

type Children = ReadonlyArray<Html | string>

export const panel = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly padded?: boolean | "sm" | undefined
		readonly tone?: PanelTone | undefined
		readonly edge?: keyof typeof panelEdgeStyles | undefined
		/** Hairlines between the panel's rows. */
		readonly divided?: boolean | undefined
		readonly className?: string | undefined
		/** Props spread after the panel's own (a `ref` target marker, an id). */
		readonly attributes?: ReadonlyArray<Attribute<M>> | undefined
		/** `render={<figure />}` or `render={<pre />}`; a `section` by default. */
		readonly as?: "figure" | "pre" | undefined
	},
	children: Children,
): Html => {
	const attributes = [
		h.Class(
			cn(
				panelStyles,
				panelToneStyles[options.tone ?? "default"],
				panelEdgeStyles[options.edge ?? "default"],
				options.divided === true && panelDividedStyles,
				options.padded === "sm"
					? panelPaddingStyles.sm
					: options.padded === true
						? panelPaddingStyles.md
						: null,
				options.className,
			),
		),
		h.DataAttribute("slot", "panel"),
		...(options.attributes ?? []),
	]
	switch (options.as) {
		case "figure":
			return h.figure(attributes, children)
		case "pre":
			return h.pre(attributes, children)
		default:
			return h.section(attributes, children)
	}
}

export const panelTitle = <M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
	h.h3([h.Class(cn(panelTitleStyles, className)), h.DataAttribute("slot", "panel-title")], children)

export interface PanelHeaderOptions {
	readonly title?: Html | string | undefined
	/** A quiet line under the title saying what the panel holds. */
	readonly description?: Html | string | undefined
	/** Marker beside the title saying what the panel is filtered to. */
	readonly scope?: Html | undefined
	readonly action?: Html | undefined
	/** Bottom border under the strip; chart panels turn it off. */
	readonly divided?: boolean | undefined
	readonly className?: string | undefined
	/** Replaces the title row. */
	readonly children?: Children | undefined
}

const titleRow = <M>(h: HtmlBuilder<M>, options: PanelHeaderOptions): Html =>
	options.description === undefined
		? titleLine(h, options)
		: h.div(
				[h.Class(panelHeaderTitleStackStyles)],
				[
					titleLine(h, options),
					h.p([h.Class(typographyClass({ size: "2xs", tone: "subtle" }))], [options.description]),
				],
			)

const titleLine = <M>(h: HtmlBuilder<M>, options: PanelHeaderOptions): Html =>
	h.div(
		[h.Class(panelHeaderTitleRowStyles)],
		[
			...(options.title === undefined ? [] : [panelTitle(h, [options.title])]),
			...(options.scope ? [options.scope] : []),
		],
	)

const actionSlot = <M>(h: HtmlBuilder<M>, action: Html): Html =>
	h.div([h.Class(panelHeaderActionStyles)], [action])

export const panelHeader = <M>(h: HtmlBuilder<M>, options: PanelHeaderOptions): Html =>
	h.header(
		[
			h.Class(
				cn(
					panelHeaderStyles,
					(options.divided ?? true) ? panelHeaderDividedStyles : panelHeaderUndividedStyles,
					options.className,
				),
			),
			h.DataAttribute("slot", "panel-header"),
		],
		[
			...(options.children ?? [titleRow(h, options)]),
			...(options.action ? [actionSlot(h, options.action)] : []),
		],
	)

export const panelBody = <M>(h: HtmlBuilder<M>, children: Children, className?: string): Html =>
	h.div([h.Class(cn(panelBodyStyles, className)), h.DataAttribute("slot", "panel-body")], children)

/** A chart's frame under a `panelHeader`: side padding, a little room above and more below. */
export const panelChartBody = <M>(h: HtmlBuilder<M>, children: Children): Html =>
	h.div([h.Class("px-4 pt-3 pb-4")], children)
