/**
 * The integration infra pages' shared pieces (Effect UI), as `page/infra/kit/hero-chip`'s
 * `heroFieldChip`, `page/infra-integrations/kit/window-sparkline` and `kit/empty-states`.
 */
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type ButtonOptions, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../route"
import { type HeroFieldChipOptions, heroFieldChipClass } from "../pages/infra/model/kit/hero-chip"
import {
	type SparkPoint,
	sparkPath,
	sparkSegments,
	type SparkWindow,
} from "../pages/infra-integrations/model/kit/window-sparkline"
import { type DocsPage, docsUrl } from "./docs"

/** The muted label, the value at full contrast and, for a picker, the caret. */
export const HeroFieldChipParts = <M>(h: Html.H<M>, options: HeroFieldChipOptions) => {
	const value = Typography(h, { tone: "foreground", truncate: true, className: "min-w-0" }).children(
		options.value,
	)
	// An empty label leaves the value alone, with no stray gap before it.
	const label = options.label === "" ? [] : [h.span.class("shrink-0").children(options.label)]
	return [
		...(options.isValueFirst === true ? [value, ...label] : [...label, value]),
		...(options.isPicker === true ? [Icon(h, "ChevronDownIcon", { className: "size-3 shrink-0" })] : []),
	]
}

/** A static label-and-value chip in a page's title row, titled with its full text. */
export const HeroFieldChip = <M>(h: Html.H<M>, options: Omit<HeroFieldChipOptions, "isPicker">) =>
	h.span
		.attrs({
			class: heroFieldChipClass(false),
			"data-slot": "badge",
			title:
				options.isValueFirst === true
					? `${options.value} ${options.label}`
					: `${options.label} ${options.value}`,
		})
		.children(...HeroFieldChipParts(h, options))

export type WindowSparklineOptions = Readonly<{
	points: ReadonlyArray<SparkPoint>
	window: SparkWindow
	/** A CSS colour for the stroke; `currentColor` takes the class's text colour. */
	color: string
	className?: string
	label?: string
	floor?: number
}>

/** A thin line placed on the time window; a missing bucket breaks the line instead of bridging it. */
export const WindowSparkline = <M>(h: Html.H<M>, options: WindowSparklineOptions) =>
	h.svg
		.attrs({
			viewBox: "0 0 100 28",
			preserveAspectRatio: "none",
			fill: "none",
			class: cn("block h-7 w-full", options.className),
			...(options.label === undefined
				? { "aria-hidden": "true" }
				: { role: "img", "aria-label": options.label }),
		})
		.children(
			h.path.attrs({
				d: sparkPath(sparkSegments(options.points, options.window, options.floor)),
				stroke: options.color,
				"stroke-width": "1.5",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
				"vector-effect": "non-scaling-stroke",
			}),
		)

export type IntegrationLinkActionsOptions = Readonly<{
	/** The `/integrations?integration=` id the button opens. */
	integration: string
	actionLabel: string
	actionVariant?: ButtonOptions["variant"]
	docsPage?: DocsPage
}>

/** The integration-page button plus an optional docs link. */
export const IntegrationLinkActions = <M>(h: Html.H<M>, options: IntegrationLinkActionsOptions) =>
	EmptyActions(h).children(
		LinkButton(
			h,
			{
				size: "sm",
				variant: options.actionVariant,
				href: hrefOf(AppRoute.Integrations({ search: { integration: options.integration } })),
			},
			[options.actionLabel],
		),
		options.docsPage === undefined ? null : DocsLink(h, docsUrl(options.docsPage)),
	)

/** A tab strip's place while its tabs load: its height and rule, so the page below stays put. */
export const TabStripLoading = <M>(h: Html.H<M>) =>
	h.div
		.attrs({ "aria-hidden": "true", class: "box-content flex h-9 items-center gap-6 border-b" })
		.children(
			Skeleton(h, { className: "h-3.5 w-20" }),
			Skeleton(h, { className: "h-3.5 w-16" }),
			Skeleton(h, { className: "h-3.5 w-16" }),
		)

/** A row's facts, the empty ones dropped, joined with middle dots ("prod · us-east-1"). */
export const joinDot = (parts: ReadonlyArray<string>) =>
	Arr.join(
		Arr.filter(parts, (part) => part !== ""),
		" · ",
	)
