import type { Html } from "effect/ui/html"
import type { View } from "effect/ui"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { ColumnHead } from "../../../kit/DataTable"

/**
 * The workload and node tables' lanes, keyed on the page column: each shows once the row holds it
 * (padding 32 + name 256 + 16 per gap + the lanes before it) plus 56 of slack for the page gutter and a
 * classic scrollbar. The figure needs 400, last seen 512, the meters 856; until then they sit under the name.
 */
export const K8S_LANES = {
	figure: "hidden w-24 @min-[456px]/page:block",
	figureHead: "hidden @min-[456px]/page:flex",
	lastSeen: "hidden w-24 text-right @min-[568px]/page:block",
	lastSeenHead: "hidden @min-[568px]/page:flex",
	meters: "hidden w-82 @min-[912px]/page:block",
	metersUnderName: "mt-2 @min-[912px]/page:hidden",
} as const

/** The meter lane stacks CPU over memory, so one label heads both and each keeps its sort beside it. */
export const MeterLaneHead = <M>(h: Html.H<M>, label: string, heads: ReadonlyArray<View.Content<M>>) =>
	h.div
		.class("hidden w-82 items-center gap-4 @min-[912px]/page:flex")
		.children(ColumnHead(h, { label, width: "" }), ...heads)

/** A row's loading cells after its name and meta line: the meters under the name, then the lanes. */
export const MetersUnderNameSkeleton = <M>(h: Html.H<M>) =>
	Skeleton(h, { className: "mt-2 h-6 w-48 @min-[912px]/page:hidden" })

export const MeterLaneSkeleton = <M>(h: Html.H<M>) =>
	Skeleton(h, { className: "hidden h-6 w-82 @min-[912px]/page:block" })

export const FigureLaneSkeletons = <M>(h: Html.H<M>) => [
	Skeleton(h, { className: "hidden h-3 w-24 @min-[456px]/page:block" }),
	Skeleton(h, { className: "hidden h-3 w-24 @min-[568px]/page:block" }),
]
