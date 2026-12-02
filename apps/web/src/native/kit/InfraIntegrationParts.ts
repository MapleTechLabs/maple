// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The integration infra pages' shared pieces (Effect UI), as `page/infra/kit/hero-chip`'s
 * `heroFieldChip`, `page/infra-integrations/kit/window-sparkline`, `kit/empty-states` and
 * `page/kit/integration-empty`'s `integrationConnectCta`.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type ButtonOptions, LinkButton } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../route"
import { type HeroFieldChipOptions, heroFieldChipClass } from "../../page/infra/kit/hero-chip"
import {
	type SparkPoint,
	sparkPath,
	sparkSegments,
	type SparkWindow,
} from "../../page/infra-integrations/kit/window-sparkline"
import { type DocsPage, docsUrl } from "../../page/kit/docs"
import type { IntegrationBrand, IntegrationFeature } from "../../page/kit/integration-empty"
import {
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "./IntegrationEmpty"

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

export type IntegrationNotConnectedOptions<M> = IntegrationLinkActionsOptions &
	Readonly<{ icon: View.Content<M>; title: string; description: string }>

/** An integration page's state that a step on its integration page resolves. */
export const IntegrationNotConnected = <M>(h: Html.H<M>, options: IntegrationNotConnectedOptions<M>) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(options.icon),
			EmptyTitle(h).children(options.title),
			EmptyDescription(h).children(options.description),
		),
		EmptyContent(h).children(IntegrationLinkActions(h, options)),
	)

export type IntegrationConnectCtaOptions = Readonly<{
	brand: IntegrationBrand
	features: ReadonlyArray<IntegrationFeature>
	hint: string
	/** "Connect Railway". */
	label: string
	/** The connect flow, opened at the source's Connect step (`/sources/new?integration=`). */
	href: string
}>

/** An infra page with nothing connected: what it will show, and one way to the connect flow. */
export const IntegrationConnectCta = <M>(h: Html.H<M>, options: IntegrationConnectCtaOptions) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, options.features),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, options.brand),
			IntegrationEmptyHint(h, [options.hint]),
			LinkButton(h, { href: options.href }, [options.label, Icon(h, "ArrowRightIcon", { size: 14 })]),
		),
	)

/** A row's facts, the empty ones dropped, joined with middle dots ("prod · us-east-1"). */
export const joinDot = (parts: ReadonlyArray<string>) =>
	Arr.join(
		Arr.filter(parts, (part) => part !== ""),
		" · ",
	)
