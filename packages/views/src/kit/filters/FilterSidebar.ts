// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { isSameFailure, type LoadFailure } from "../../data/load-failure"
import { Button } from "../Button"
import { Separator } from "../Display"
import { ErrorState } from "../ErrorState"
import { Eyebrow } from "../Eyebrow"
import { ScrollArea } from "../ScrollArea"
import { Skeleton } from "../Skeleton"

// The filter rail (Effect UI), as `../../ui/filters/filter-sidebar`: its frame, header, groups,
// body, loading and error states.

/**
 * The filter rail's frame: dims while a refetch runs over the facets it shows. `isIdle` marks a rail
 * with nothing to offer, so the inline rail gives its width back to the content. Chain `.children`.
 */
export const FilterSidebarFrame = <M>(
	h: Html.H<M>,
	options: Readonly<{
		isWaiting?: boolean | undefined
		isIdle?: boolean | undefined
		className?: string | undefined
	}>,
) => {
	const isWaiting = options.isWaiting ?? false
	return h.div.attrs({
		class: cn("flex h-full w-full flex-col", refreshingClass(isWaiting), options.className),
		"aria-busy": isWaiting ? "true" : undefined,
		"data-rail-idle": options.isIdle === true ? "" : undefined,
	})
}

/** The rail's header; `onClear` shows "Clear all" when a filter is set. */
export const FilterSidebarHeader = <M>(
	h: Html.H<M>,
	options: Readonly<{ title?: string | undefined; onClear?: M | undefined }> = {},
) => {
	const { onClear } = options
	return h.div.class("flex h-8 items-center justify-between py-2").children(
		Eyebrow(h, { as: "h3", variant: "label", className: "font-semibold text-foreground" }, [
			options.title ?? "Filters",
		]),
		onClear !== undefined &&
			Button(
				h,
				{
					variant: "link",
					size: "xs",
					className: "px-0 text-muted-foreground hover:text-foreground active:text-foreground",
				},
				["Clear all"],
			).on("click", onClear),
	)
}

/** The header's rule, edge to edge across the rail like the shell's own dividers. */
const RailRule = <M>(h: Html.H<M>) =>
	Separator(h, "horizontal", "-mx-4 my-2 data-[orientation=horizontal]:w-auto")

/** The heading of a group that is not a collapsible `FilterSection`, spaced like that section's. */
export const FilterSidebarGroupLabel = <M>(
	h: Html.H<M>,
	title: string,
	trailing: ReadonlyArray<View.Content<M> | string> = [],
) =>
	h.div
		.class("flex items-center gap-1 py-2")
		.children(
			Eyebrow(h, { as: "h4", variant: "label", className: "text-muted-foreground" }, [title]),
			...trailing,
		)

/** A rule between groups of sections inside the body. */
export const FilterSidebarDivider = <M>(h: Html.H<M>) => Separator(h, "horizontal", "my-2")

/** Separator, the scrolling section list and its bottom fade; siblings, so a tuple. */
export const FilterSidebarBody = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	idPrefix: string,
	children: C,
) =>
	[
		RailRule(h),
		// Bleeds into the rail's right padding: the scrollbar sits in that gutter, the rows keep its edge.
		h.div.class("relative -mr-4 min-h-0 flex-1").children(
			ScrollArea(h, { className: "h-full", idPrefix }).children(
				h.div.class("space-y-1 pr-4 pb-6").children(children),
			),
			h.div.attrs({
				"aria-hidden": "true",
				class: "pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-background to-transparent",
			}),
		),
	] as const

const OPTION_WIDTHS = ["w-[58%]", "w-[72%]", "w-[44%]", "w-[64%]", "w-[50%]"]
const LABEL_WIDTHS = ["w-14", "w-20", "w-16", "w-12"]

/** Shaped like the loaded rail so nothing jumps in. */
export const FilterSidebarLoading = <M>(h: Html.H<M>, sectionCount = 3) =>
	FilterSidebarFrame(h, {}).children(
		h.div.attrs({ "aria-busy": "true", class: "contents" }).children(
			h.div.class("flex h-8 items-center py-2").children(Skeleton(h, { className: "h-2.5 w-12" })),
			RailRule(h),
			h.div.class("space-y-1").children(
				Arr.map(Arr.range(0, Num.decrement(sectionCount)), (section) =>
					h.div.class("pb-2").children(
						h.div.class("flex h-7 items-center").children(
							Skeleton(h, {
								className: cn(
									"h-2",
									LABEL_WIDTHS[Num.remainder(section, LABEL_WIDTHS.length)],
								),
							}),
						),
						h.div.class("space-y-1.5").children(
							Arr.map(Arr.range(0, Num.decrement(section === 0 ? 2 : 4)), (row) =>
								h.div.class("flex h-4 items-center gap-2").children(
									Skeleton(h, { className: "size-3.5 shrink-0 rounded-sm" }),
									Skeleton(h, {
										className: cn(
											"h-2.5",
											OPTION_WIDTHS[
												Num.remainder(Num.sum(section, row), OPTION_WIDTHS.length)
											],
										),
									}),
									Skeleton(h, { className: "ml-auto h-2.5 w-5 shrink-0" }),
								),
							),
						),
					),
				),
			),
		),
	)

/** Nothing to filter and no filter set. */
export const FilterSidebarEmpty = <M>(h: Html.H<M>) =>
	FilterSidebarFrame(h, { isIdle: true }).children(
		FilterSidebarHeader(h),
		RailRule(h),
		h.div
			.class("space-y-1 py-2")
			.children(
				h.p.class("font-prose text-xs font-medium text-foreground").children("Nothing to filter yet"),
				h.p
					.class("font-prose text-xs leading-relaxed text-muted-foreground")
					.children("Filters fill in from the values in your data once it arrives."),
			),
	)

/**
 * The filter sidebar's failure state. One quiet line when the main panel shows the same failure
 * (`mainFailure`); otherwise the rail is the only place it shows, so it keeps the full message.
 */
export const FilterSidebarError = <M>(
	h: Html.H<M>,
	failure: LoadFailure,
	onRetry?: M,
	mainFailure?: LoadFailure,
) => {
	// The main panel shows the same failure, so the inline rail steps aside.
	const isEchoed = mainFailure !== undefined && isSameFailure(mainFailure, failure)
	return FilterSidebarFrame(h, { isIdle: isEchoed }).children(
		FilterSidebarHeader(h),
		RailRule(h),
		isEchoed
			? ErrorState(h, {
					failure,
					onRetry,
					variant: "quiet",
					title: "Filters unavailable",
					// The main panel shows the same failure with its own Try again.
					hidesRetryButton: true,
					className: "py-2",
				})
			: ErrorState(h, { failure, onRetry, variant: "inline" }),
	)
}
