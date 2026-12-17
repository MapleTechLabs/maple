// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The infra detail pages' header and rail pieces (Effect UI), as `page/infra/kit/hero-chip`,
 * `page-parts`' `pageHeroParts` and `resource-attributes`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { DetailRailGroup } from "@maple/views/kit/DetailRail"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Badge } from "@maple/views/kit/Display"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { DetailTitle } from "./DetailHeader"

/** A plain-text chip titles itself with its text, so a long value stays readable. */
export const HeroChip = <M>(
	h: Html.H<M>,
	content: string | ReadonlyArray<View.Content<M> | string>,
	title?: string,
) => {
	const children = typeof content === "string" ? [content] : content
	const texts = Arr.filter(children, (child): child is string => typeof child === "string")
	const resolvedTitle = title ?? (texts.length === children.length ? Arr.join(texts, "") : undefined)
	return Badge(h, { variant: "meta", size: "xs", mono: true, className: "min-w-0" })
		.attrs({ title: resolvedTitle })
		.children(Typography(h, { truncate: true, className: "min-w-0" }).children(children))
}

export type PageHeroOptions<M> = Readonly<{
	title: string
	/** A detail page's kind, above the title ("Pod", "Host"). */
	kind?: string | undefined
	/** Before the title, outside its truncation: a resource's icon tile. */
	leading?: View.Content<M> | undefined
	description?: string | undefined
	/** A title that is machine text: a host, a pod, a container. */
	mono?: boolean | undefined
	meta?: ReadonlyArray<View.Content<M>> | undefined
	/** Beside the title: a status badge. */
	trailing?: View.Content<M> | ReadonlyArray<View.Content<M>> | undefined
}>

/** A detail page's title for the page header, and its meta chips for the body (`null` with none). */
export const PageHeroParts = <M>(h: Html.H<M>, options: PageHeroOptions<M>) => ({
	title: DetailTitle(h, {
		kind: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.kind), (kind) => [kind])),
		title: [options.title],
		leading: options.leading,
		trailing: options.trailing,
		description:
			options.description === undefined || options.description === ""
				? undefined
				: [options.description],
		mono: options.mono,
	}),
	body:
		options.meta === undefined || options.meta.length === 0
			? null
			: HStack(h, { gap: "2", wrap: true }).children(options.meta),
})

/** The infra detail rail's attribute group, flat like every other rail group. */
export const ResourceAttributesCard = <M>(h: Html.H<M>) => DetailRailGroup(h, "Resource attributes")

const SKELETON_ROWS = [
	["w-12", "w-24"],
	["w-16", "w-28"],
	["w-10", "w-20"],
	["w-14", "w-32"],
	["w-12", "w-16"],
	["w-16", "w-24"],
] as const

export const ResourceAttributesCardSkeleton = <M>(h: Html.H<M>) =>
	h.div
		.attr("aria-busy", "true")
		.children(
			DetailRailGroup(h, "Resource attributes").children(
				Arr.map(SKELETON_ROWS, ([label, value]) =>
					HStack(h, { gap: "3", align: "center", justify: "between", className: "py-1" }).children(
						Skeleton(h, { className: `h-2.5 ${label}` }),
						Skeleton(h, { className: `h-2.5 ${value}` }),
					),
				),
			),
		)

/** A titled run of attribute rows inside the resource attributes group. */
export const AttributeSection = <M, R = never>(h: Html.H<M>, title: string, rows: View.Children<M, R>) =>
	h.div
		.class("space-y-0.5 py-2 first:pt-0 last:pb-0")
		.children(
			Typography(h, { size: "2xs", tone: "muted", weight: "medium", as: "div" }).children(title),
			h.div.children(rows),
		)

/** A detail page's summary when the resource sent nothing in the window. */
export const NoMetricsMessage = <M>(h: Html.H<M>, noun: string, actions?: ReadonlyArray<View.Content<M>>) =>
	EmptyMessage(h, {
		dashed: true,
		className: "flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-left",
	}).children(
		Typography(h, { size: "sm", tone: "muted", className: "min-w-0 flex-1" }).children(
			`No metrics arrived for this ${noun} in this window. Try a wider range or follow the checks below.`,
		),
		actions !== undefined &&
			actions.length > 0 &&
			HStack(h, { gap: "2", wrap: true, className: "shrink-0" }).children(actions),
	)
