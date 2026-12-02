// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { DetailRailRowOptions, DetailRailStat } from "../ui/detail-rail"
import { eyebrowVariants } from "../ui/eyebrow.styles"
import { Eyebrow } from "./Eyebrow"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
import { Typography } from "./Typography"

// The detail page's right rail (Effect UI), as `../ui/detail-rail`. Each helper's builder is the
// value hole: `DetailRailRow(h, { label }).children(value)` lands the value on the right.

export type { DetailRailRowOptions, DetailRailStat } from "../ui/detail-rail"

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
	h.div
		.class("min-w-0")
		.forward((value) =>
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
