import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { eyebrow } from "@maple/views/ui/eyebrow"

// A section's heading: a title row with hint, count and actions, or the eyebrow label.

export type SectionHeadingOptions = Readonly<{
	title: string
	/** The eyebrow label above a form group or rail section, `mb-3` below. */
	variant?: "title" | "eyebrow" | undefined
	hint?: string | undefined
	count?: Html | string | undefined
	badge?: Html | undefined
	actions?: Html | undefined
	as?: "h2" | "h3" | undefined
	/** The heading element's id, for a section `aria-labelledby` it. */
	id?: string | undefined
	className?: string | undefined
}>

export const sectionHeading = <M>(h: HtmlBuilder<M>, options: SectionHeadingOptions): Html => {
	const titleChildren = [
		options.title,
		...(options.count === undefined
			? []
			: [h.span([h.Class("ml-2 font-mono text-xs text-muted-foreground")], [options.count])]),
	]
	const titleAttributes = [
		...(options.id === undefined ? [] : [h.Id(options.id)]),
		h.Class("text-sm font-medium text-foreground"),
	]
	const heading =
		options.variant === "eyebrow"
			? eyebrow(
					h,
					{
						as: options.as ?? "h2",
						className: cn(
							"mb-3 block",
							options.actions === undefined ? options.className : "mb-0",
						),
						attributes: options.id === undefined ? [] : [h.Id(options.id)],
					},
					[
						options.title,
						...(options.count === undefined
							? []
							: [h.span([h.Class("ml-2 font-mono")], [options.count])]),
					],
				)
			: h.div(
					[
						h.Class(
							cn(
								"flex items-baseline gap-2.5",
								options.actions === undefined && options.className,
							),
						),
					],
					[
						options.as === "h3"
							? h.h3(titleAttributes, titleChildren)
							: h.h2(titleAttributes, titleChildren),
						...(options.badge === undefined ? [] : [options.badge]),
						...(options.hint
							? [h.span([h.Class("text-xs text-muted-foreground")], [options.hint])]
							: []),
					],
				)
	if (options.actions === undefined) return heading
	return h.div(
		[h.Class(cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-2", options.className))],
		[heading, options.actions],
	)
}
