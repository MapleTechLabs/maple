// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { eyebrowVariants } from "./eyebrow.styles"
import type { IconName } from "./icons.generated"
import { CopyButton } from "./CopyButton"
import { Eyebrow } from "./Eyebrow"
import { tooltipTrigger } from "./TooltipTrigger"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
import { Typography } from "./Typography"

// The detail page's right rail (Effect UI). Each helper's builder is the
// value hole: `DetailRailRow(h, { label }).children(value)` lands the value on the right.

export type DetailRailRowOptions = Readonly<{
	/** A glyph before the label; give every row in a rail one or none. */
	icon?: IconName
	label: string
	hint?: string | undefined
	title?: string | undefined
	labelWidth?: string
	className?: string
}>

export type DetailRailStat = Readonly<{
	label: string
	value: string
	/** A share or unit after the value, quieter than it. */
	detail?: string
	tone?: "error"
}>

/** A navigation row in a detail rail. */
export const DetailRailLink = <M>(h: Html.H<M>, href: string) =>
	h.a.attrs({
		href,
		class: "group -mx-2 flex h-8 items-center gap-2 rounded-md px-2 text-xs text-foreground-soft hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground",
	})

/** An eyebrow-titled section of the right rail; the children go under the eyebrow. */
export const DetailRailGroup = <M>(h: Html.H<M>, label: string, className?: string) =>
	h.div.class("flex flex-col gap-1").forward((rows) =>
		h.section
			.attrs({
				"data-slot": "detail-rail-group",
				class: cn(
					"flex flex-col gap-1.5 border-b border-border-subtle px-4 py-3.5 last:border-b-0",
					className,
				),
			})
			.children(Eyebrow(h, { as: "h3" }, [label]), rows),
	)

/** `DetailRail.Row`: label (and hint) on the left, the value right-aligned. */
export const DetailRailRow = <M>(h: Html.H<M>, options: DetailRailRowOptions) =>
	h.div.class("flex min-w-0 items-center justify-end").forward((value) =>
		h.div
			.attrs({
				"data-slot": "detail-rail-row",
				title: options.title,
				class: cn("grid min-h-8 items-center gap-x-3 py-0.5", options.className),
				style: styleText({ "grid-template-columns": `${options.labelWidth ?? "88px"} 1fr` }),
			})
			.children(
				h.span.class("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground").children(
					options.icon !== undefined &&
						Icon(h, options.icon, {
							className: "size-3.5 shrink-0 text-foreground-subtle",
						}).attrs({
							"aria-hidden": "true",
						}),
					h.span
						.class("flex min-w-0 flex-col")
						.children(
							h.span.class("truncate").children(options.label),
							options.hint !== undefined &&
								options.hint !== "" &&
								h.span
									.class("truncate text-3xs text-foreground-subtle")
									.children(options.hint),
						),
				),
				value,
			),
	)

/** `DetailRail.Stats`: a group's figures two to a line, value over label, so they read at a glance. */
export const DetailRailStats = <M>(h: Html.H<M>, stats: ReadonlyArray<DetailRailStat>) =>
	h.dl.attrs({ "data-slot": "detail-rail-stats", class: "grid grid-cols-2 gap-x-3 gap-y-3 py-1" }).children(
		Arr.map(stats, (stat) =>
			h.div.class("flex min-w-0 flex-col-reverse gap-0.5").children(
				h.dt.class(`truncate ${eyebrowVariants({ variant: "overline" })}`).children(stat.label),
				h.dd.class("flex min-w-0 items-baseline gap-1.5").children(
					Typography(h, {
						size: "sm",
						weight: "medium",
						numeric: true,
						tone: stat.tone ?? "foreground",
						as: "span",
					}).children(stat.value),
					stat.detail !== undefined &&
						Typography(h, {
							size: "2xs",
							numeric: true,
							tone: "muted",
							truncate: true,
							as: "span",
						}).children(stat.detail),
				),
			),
		),
	)

/** `DetailRail.Field`: label over value, for values too wide for a row. */
export const DetailRailField = <M>(
	h: Html.H<M>,
	options: Readonly<{ label: string; hint?: string | undefined; title?: string | undefined }>,
) =>
	h.div.class("min-w-0").forward((value) =>
		h.div
			.attrs({
				"data-slot": "detail-rail-field",
				title: options.title,
				class: "flex flex-col gap-1 py-1",
			})
			.children(
				h.span
					.class("flex items-baseline gap-1.5 text-xs text-muted-foreground")
					.children(
						h.span.children(options.label),
						options.hint !== undefined &&
							options.hint !== "" &&
							h.span.class("text-3xs text-foreground-subtle").children(options.hint),
					),
				value,
			),
	)

export type DetailRailMetaRowOptions<M, R = never> = Readonly<{
	label: string
	value: string | null | undefined
	valueClassName?: string | undefined
	/** A glyph before the label; give every row in a rail one or none. */
	icon?: IconName | undefined
	/** The hover-revealed copy button (its own component): copies `copyValue`, else `value`. */
	copyable?: boolean | undefined
	copyValue?: string | undefined
	/** Shown over the value on hover. */
	tooltip?: string | undefined
	/** An element shown in place of `value`'s text (a timestamp); `value` still gates and copies the row. */
	display?: View.Content<M, R> | undefined
}>

const withTooltip = <M, R>(h: Html.H<M>, tooltip: string | undefined, value: View.Content<M, R>) =>
	tooltip === undefined || tooltip === ""
		? value
		: h.span
				.attrs({
					class: "cursor-default",
					"data-base-ui-tooltip-trigger": "",
					"data-slot": "tooltip-trigger",
					...tooltipTrigger(tooltip),
				})
				.children(value)

/** `DetailRail.MetaRow`: the mono, divider-separated row of infra rails; nothing for an absent value. */
export const DetailRailMetaRow = <M, R = never>(h: Html.H<M>, options: DetailRailMetaRowOptions<M, R>) => {
	const value = options.value
	if (value === null || value === undefined || value === "") return null
	const isCopyable = options.copyable === true || Boolean(options.copyValue)
	return h.div
		.attrs({
			"data-slot": "detail-rail-meta-row",
			class: "group flex items-baseline justify-between gap-3 border-b border-border-subtle py-1.5 last:border-0",
		})
		.children(
			h.span
				.class("flex shrink-0 items-center gap-1.5 font-mono text-2xs text-muted-foreground")
				.children(
					options.icon !== undefined &&
						Icon(h, options.icon, {
							className: "size-3.5 shrink-0 self-center text-foreground-subtle",
						}),
					options.label,
				),
			h.div.class("flex min-w-0 items-center gap-1.5 text-2xs").children(
				withTooltip(
					h,
					options.display === undefined ? options.tooltip : undefined,
					h.span
						.class(
							cn(
								"break-all text-right font-mono text-2xs text-foreground-soft",
								options.valueClassName,
							),
						)
						.children(options.display ?? value),
				),
				isCopyable &&
					CopyButton(h, {
						key: `copy-${options.label}`,
						props: {
							value: options.copyValue ?? value,
							label: options.label,
							iconSize: 11,
							className:
								"size-5 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100",
						},
					}),
			),
		)
}
