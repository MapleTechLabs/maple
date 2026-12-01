import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { type CopyStatus, copyButton } from "./copy-button"
import { eyebrow } from "./eyebrow"
import { eyebrowVariants } from "./eyebrow.styles"
import { icon, type IconName } from "./icon"
import { tooltipTrigger } from "./tooltip-host"
import { typography } from "./typography"

// The detail page's right rail: eyebrow-titled groups of rows and fields.

type Children = ReadonlyArray<Html | string>

/** An eyebrow-titled section of the right rail. */
export const detailRailGroup = <M>(
	h: HtmlBuilder<M>,
	label: string,
	children: Children,
	className?: string,
): Html =>
	h.section(
		[
			h.DataAttribute("slot", "detail-rail-group"),
			h.Class(
				cn(
					"flex flex-col gap-1.5 border-b border-border-subtle px-4 py-3.5 last:border-b-0",
					className,
				),
			),
		],
		[eyebrow(h, { as: "h3" }, [label]), h.div([h.Class("flex flex-col gap-1")], children)],
	)

export type DetailRailRowOptions = Readonly<{
	/** A glyph before the label; give every row in a rail one or none. */
	icon?: IconName
	label: string
	hint?: string | undefined
	title?: string | undefined
	labelWidth?: string
	className?: string
}>

/** `DetailRail.Row`: label (and hint) on the left, the value right-aligned. */
export const detailRailRow = <M>(
	h: HtmlBuilder<M>,
	options: DetailRailRowOptions,
	children: Children,
): Html =>
	h.div(
		[
			h.DataAttribute("slot", "detail-rail-row"),
			...(options.title === undefined ? [] : [h.Title(options.title)]),
			h.Class(cn("grid min-h-8 items-center gap-x-3 py-0.5", options.className)),
			h.Style({ "grid-template-columns": `${options.labelWidth ?? "88px"} 1fr` }),
		],
		[
			h.span(
				[h.Class("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground")],
				[
					...(options.icon === undefined
						? []
						: [
								icon(h, options.icon, {
									className: "size-3.5 shrink-0 text-foreground-subtle",
									attributes: [h.AriaHidden(true)],
								}),
							]),
					h.span(
						[h.Class("flex min-w-0 flex-col")],
						[
							h.span([h.Class("truncate")], [options.label]),
							...(options.hint
								? [
										h.span(
											[h.Class("truncate text-3xs text-foreground-subtle")],
											[options.hint],
										),
									]
								: []),
						],
					),
				],
			),
			h.div([h.Class("flex min-w-0 items-center justify-end")], children),
		],
	)

export type DetailRailStat = Readonly<{
	label: string
	value: string
	/** A share or unit after the value, quieter than it. */
	detail?: string
	tone?: "error"
}>

/** `DetailRail.Stats`: a group's figures two to a line, value over label, so they read at a glance. */
export const detailRailStats = <M>(h: HtmlBuilder<M>, stats: ReadonlyArray<DetailRailStat>): Html =>
	h.dl(
		[h.DataAttribute("slot", "detail-rail-stats"), h.Class("grid grid-cols-2 gap-x-3 gap-y-3 py-1")],
		Arr.map(stats, (stat) =>
			h.div(
				[h.Class("flex min-w-0 flex-col-reverse gap-0.5")],
				[
					h.dt([h.Class(`truncate ${eyebrowVariants({ variant: "overline" })}`)], [stat.label]),
					h.dd(
						[h.Class("flex min-w-0 items-baseline gap-1.5")],
						[
							typography(
								h,
								{
									size: "sm",
									weight: "medium",
									numeric: true,
									tone: stat.tone ?? "foreground",
									as: "span",
								},
								[stat.value],
							),
							...(stat.detail === undefined
								? []
								: [
										typography(
											h,
											{
												size: "2xs",
												numeric: true,
												tone: "muted",
												truncate: true,
												as: "span",
											},
											[stat.detail],
										),
									]),
						],
					),
				],
			),
		),
	)

/** `DetailRail.Field`: label over value, for values too wide for a row. */
export const detailRailField = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ label: string; hint?: string | undefined; title?: string }>,
	children: Children,
): Html =>
	h.div(
		[
			h.DataAttribute("slot", "detail-rail-field"),
			...(options.title === undefined ? [] : [h.Title(options.title)]),
			h.Class("flex flex-col gap-1 py-1"),
		],
		[
			h.span(
				[h.Class("flex items-baseline gap-1.5 text-xs text-muted-foreground")],
				[
					h.span([], [options.label]),
					...(options.hint
						? [h.span([h.Class("text-3xs text-foreground-subtle")], [options.hint])]
						: []),
				],
			),
			h.div([h.Class("min-w-0")], children),
		],
	)

const withTooltip = <M>(h: HtmlBuilder<M>, tooltip: string | undefined, value: Html): Html =>
	tooltip === undefined || tooltip === ""
		? value
		: h.span(
				[
					h.Class("cursor-default"),
					h.DataAttribute("base-ui-tooltip-trigger", ""),
					h.DataAttribute("slot", "tooltip-trigger"),
					...tooltipTrigger(h, tooltip),
				],
				[value],
			)

/** `DetailRail.MetaRow`: the mono, divider-separated row of infra rails; nothing for an absent value. */
export const detailRailMetaRow = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		label: string
		value: string | null | undefined
		valueClassName?: string | undefined
		/** A glyph before the label; give every row in a rail one or none. */
		icon?: IconName | undefined
		/** `copyable`: the hover-revealed copy button, its status and click owned by the page. */
		copy?: Readonly<{ status: CopyStatus; onClick: M }> | undefined
		/** `tooltip`: shown over the value on hover. */
		tooltip?: string | undefined
		/** An element shown in place of `value`'s text (a `timestamp`); `value` still gates and copies the row. */
		display?: Html | undefined
	}>,
): Html | null =>
	options.value === null || options.value === undefined || options.value === ""
		? null
		: h.div(
				[
					h.DataAttribute("slot", "detail-rail-meta-row"),
					h.Class(
						"group flex items-baseline justify-between gap-3 border-b border-border-subtle py-1.5 last:border-0",
					),
				],
				[
					h.span(
						[
							h.Class(
								"flex shrink-0 items-center gap-1.5 font-mono text-2xs text-muted-foreground",
							),
						],
						[
							...(options.icon === undefined
								? []
								: [
										icon(h, options.icon, {
											className: "size-3.5 shrink-0 self-center text-foreground-subtle",
										}),
									]),
							options.label,
						],
					),
					h.div(
						[h.Class("flex min-w-0 items-center gap-1.5 text-2xs")],
						[
							withTooltip(
								h,
								options.display === undefined ? options.tooltip : undefined,
								h.span(
									[
										h.Class(
											cn(
												"break-all text-right font-mono text-2xs text-foreground-soft",
												options.valueClassName,
											),
										),
									],
									[options.display ?? options.value],
								),
							),
							...(options.copy === undefined
								? []
								: [
										copyButton(h, {
											status: options.copy.status,
											label: options.label,
											iconSize: 11,
											onClick: options.copy.onClick,
											className:
												"size-5 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100",
										}),
									]),
						],
					),
				],
			)
