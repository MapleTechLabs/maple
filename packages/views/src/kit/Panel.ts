// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	panelBodyStyles,
	panelDividedStyles,
	panelEdgeStyles,
	panelHeaderActionStyles,
	panelHeaderDividedStyles,
	panelHeaderStyles,
	panelHeaderTitleRowStyles,
	panelHeaderTitleStackStyles,
	panelHeaderUndividedStyles,
	panelPaddingStyles,
	panelStyles,
	panelTitleStyles,
	panelToneStyles,
} from "./panel.styles"
import { typographyClass } from "./typography.helpers"

// The flat bordered section frame (Effect UI), as `../ui/panel` draws it. `Panel`, `PanelTitle`,
// `PanelBody` and `PanelChartBody` return their builder: the caller adds the children.

export type { PanelTone } from "./panel.helpers"

export type PanelOptions = Readonly<{
	padded?: boolean | "sm" | undefined
	tone?: keyof typeof panelToneStyles | undefined
	edge?: keyof typeof panelEdgeStyles | undefined
	/** Hairlines between the panel's rows. */
	divided?: boolean | undefined
	className?: string | undefined
	/** A `figure` or `pre`; a `section` by default. */
	as?: "figure" | "pre" | undefined
	/** Lifted off the page with the raised shadow. */
	raised?: boolean | undefined
	/** Joined to a panel below (`bottom`: square bottom corners, no shadow) or above (`top`: no top edge). */
	joined?: "top" | "bottom" | undefined
	/** Edge to edge on the media backdrop, for a figure taken fullscreen. */
	bleed?: boolean | undefined
	/** The panel's own type: mono (a chart figure), small (a list row), or small and muted (a raw payload in a `pre`). */
	text?: "mono" | "xs" | "xs-muted" | "sm-muted" | undefined
	/** Inside a link card (`group`): the sunken fill while the card is hovered. */
	isGroupHovered?: boolean | undefined
	/** A collapsed card that opens on press: the stronger fill under the pointer. */
	isHoverRaised?: boolean | undefined
}>

const TEXT_STYLES = {
	mono: "font-mono",
	xs: "text-xs",
	"xs-muted": "text-xs text-muted-foreground",
	"sm-muted": "text-sm text-muted-foreground",
} as const

const JOINED_STYLES = { top: "rounded-t-none border-t-0", bottom: "rounded-b-none shadow-none" } as const

const element = <M>(h: Html.H<M>, as: PanelOptions["as"]) => {
	switch (as) {
		case "figure":
			return h.figure
		case "pre":
			return h.pre
		default:
			return h.section
	}
}

export const Panel = <M>(h: Html.H<M>, options: PanelOptions = {}) =>
	element(h, options.as).attrs({
		class: cn(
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
			options.isGroupHovered === true && "group-hover:bg-surface-sunken group-active:bg-surface-sunken",
			options.isHoverRaised === true && "hover:bg-surface-strong active:bg-surface-strong",
			options.text === undefined ? null : TEXT_STYLES[options.text],
			options.raised === true && "shadow-raised",
			options.joined === undefined ? null : JOINED_STYLES[options.joined],
			options.bleed === true && "rounded-none border-0 bg-media-backdrop",
		),
		"data-slot": "panel",
	})

export const PanelTitle = <M>(h: Html.H<M>, className?: string) =>
	h.h3.attrs({ class: cn(panelTitleStyles, className), "data-slot": "panel-title" })

export type PanelHeaderOptions<M> = Readonly<{
	title?: View.Input<M> | undefined
	/** A quiet line under the title saying what the panel holds. */
	description?: View.Input<M> | undefined
	/** Marker beside the title saying what the panel is filtered to. */
	scope?: View.Input<M> | undefined
	action?: View.Input<M> | undefined
	/** Bottom border under the strip; chart panels turn it off. */
	divided?: boolean | undefined
	className?: string | undefined
	/** Replaces the title row. */
	content?: View.Input<M> | undefined
}>

const titleLine = <M>(h: Html.H<M>, options: PanelHeaderOptions<M>) =>
	h.div
		.class(panelHeaderTitleRowStyles)
		.children(
			options.title !== undefined && PanelTitle(h).children(options.title),
			options.scope !== undefined && options.scope,
		)

const titleRow = <M>(h: Html.H<M>, options: PanelHeaderOptions<M>) =>
	options.description === undefined
		? titleLine(h, options)
		: h.div
				.class(panelHeaderTitleStackStyles)
				.children(
					titleLine(h, options),
					h.p.class(typographyClass({ size: "2xs", tone: "subtle" })).children(options.description),
				)

export const PanelHeader = <M>(h: Html.H<M>, options: PanelHeaderOptions<M>) =>
	h.header
		.attrs({
			class: cn(
				panelHeaderStyles,
				(options.divided ?? true) ? panelHeaderDividedStyles : panelHeaderUndividedStyles,
				options.className,
			),
			"data-slot": "panel-header",
		})
		.children(
			options.content === undefined ? titleRow(h, options) : options.content,
			options.action !== undefined &&
				options.action !== null &&
				options.action !== false &&
				h.div.class(panelHeaderActionStyles).children(options.action),
		)

export const PanelBody = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ class: cn(panelBodyStyles, className), "data-slot": "panel-body" })

/** A chart's frame under a `PanelHeader`: side padding, a little room above and more below. */
export const PanelChartBody = <M>(h: Html.H<M>) => h.div.class("px-4 pt-3 pb-4")
