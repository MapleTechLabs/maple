// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"

// A section's heading (Effect UI), as `page/kit/section-heading`: a title row with hint, count and
// actions, or the eyebrow label.

export type SectionHeadingOptions<M> = Readonly<{
	title: string
	/** The eyebrow label above a form group or rail section, `mb-3` below. */
	variant?: "title" | "eyebrow" | undefined
	hint?: string | undefined
	count?: View.Content<M> | string | undefined
	badge?: View.Content<M> | undefined
	actions?: View.Content<M> | undefined
	as?: "h2" | "h3" | undefined
	/** The heading element's id, for a section `aria-labelledby` it. */
	id?: string | undefined
	className?: string | undefined
}>

const TitleRow = <M>(h: Html.H<M>, options: SectionHeadingOptions<M>) =>
	h.div
		.class(cn("flex items-baseline gap-2.5", options.actions === undefined && options.className))
		.children(
			(options.as === "h3" ? h.h3 : h.h2)
				.attrs({ id: options.id, class: "text-sm font-medium text-foreground" })
				.children(
					options.title,
					options.count !== undefined &&
						h.span.class("ml-2 font-mono text-xs text-muted-foreground").children(options.count),
				),
			options.badge,
			options.hint !== undefined &&
				options.hint !== "" &&
				h.span.class("text-xs text-muted-foreground").children(options.hint),
		)

const EyebrowHeading = <M>(h: Html.H<M>, options: SectionHeadingOptions<M>) =>
	Eyebrow(
		h,
		{
			as: options.as ?? "h2",
			className: cn("mb-3 block", options.actions === undefined ? options.className : "mb-0"),
		},
		[
			options.title,
			...(options.count === undefined ? [] : [h.span.class("ml-2 font-mono").children(options.count)]),
		],
	).attrs({ id: options.id })

export const SectionHeading = <M>(h: Html.H<M>, options: SectionHeadingOptions<M>) => {
	const heading = options.variant === "eyebrow" ? EyebrowHeading(h, options) : TitleRow(h, options)
	return options.actions === undefined
		? heading
		: h.div
				.class(cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-2", options.className))
				.children(heading, options.actions)
}
