// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { DetailRailRowOptions } from "../ui/detail-rail"
import { Eyebrow } from "./Eyebrow"
import { Icon } from "./Icon"
import { styleText } from "./style-text"

// The detail page's right rail (Effect UI), as `../ui/detail-rail`. Each helper's builder is the
// value hole: `DetailRailRow(h, { label }).children(value)` lands the value on the right.

export type { DetailRailRowOptions } from "../ui/detail-rail"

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
