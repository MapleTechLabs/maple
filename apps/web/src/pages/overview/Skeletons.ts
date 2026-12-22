/** Loading shapes with the exact line heights of what replaces them, so an answer moves nothing. */
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { HStack } from "@maple/views/kit/Stack"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"

/** One line of `text-xs`. */
export const TextSkeleton = <M>(h: Html.H<M>, width: string) =>
	HStack(h, { className: "h-4" }).children(Skeleton(h, { className: cn("h-3 max-w-full", width) }))

/** `count` of the cards' two-line rows. */
export const RowsSkeleton = <M>(h: Html.H<M>, count: number) =>
	h.div.attrs({ "aria-busy": "true", class: "divide-y" }).children(
		Arr.makeBy(count, (index) =>
			HStack(h, { justify: "between", gap: "3", className: "h-[3.1875rem]" })
				.key(String(index))
				.children(
					h.div
						.class("min-w-0 flex-1 space-y-2")
						.children(
							Skeleton(h, { className: "h-3 w-2/5" }),
							Skeleton(h, { className: "h-2.5 w-3/5" }),
						),
					Skeleton(h, { className: "h-3 w-14 shrink-0" }),
				),
		),
	)

/** The three-figure row at the top of Code reviews and Web analytics. */
export const StatsSkeleton = <M>(h: Html.H<M>, titles: ReadonlyArray<string>) =>
	h.div.attrs({ "aria-busy": "true", class: "grid grid-cols-3 divide-x" }).children(
		Arr.map(titles, (title) =>
			h.div
				.key(title)
				.class("min-w-0 px-3 first:pl-0 last:pr-0")
				.children(
					Typography(h, { as: "p", size: "xs", tone: "muted", truncate: true }).children(title),
					HStack(h, { className: "mt-1 h-7" }).children(Skeleton(h, { className: "h-5 w-12" })),
				),
		),
	)
