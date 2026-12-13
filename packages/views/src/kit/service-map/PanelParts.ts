// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Num from "effect/Number"
import { getServiceColor } from "@maple/ui/lib/colors"
import { errorRateClass, errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatRate } from "@maple/ui/lib/format"
import type { EdgeLike } from "../../service-map/panel/kit"
import { cn } from "@maple/ui/lib/utils"
import { typographyClass } from "../typography.helpers"
import { stripClass } from "../rule.helpers"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "../style-text"
import { Badge } from "../Display"
import { HStack } from "../Stack"
import { TextLink } from "../TextLink"
import { Typography } from "../Typography"

// The small pieces both detail panels share (Effect UI), as `service-map/panel/kit`.

type Children<M> = ReadonlyArray<View.Content<M> | string>

/** A sampled value without a tooltip: `~` before an extrapolated value. */
export const sampled = (estimated: boolean, value: string): ReadonlyArray<string> =>
	estimated ? ["~", value] : [value]

export const MetricValue = <M>(h: Html.H<M>, className: string | undefined, children: Children<M>) =>
	h.p.class(cn("text-xl font-semibold tabular-nums text-foreground", className)).children(children)

/** A label over a big value, with an optional caption under it. */
export const MetricTile = <M>(h: Html.H<M>, label: string, value: View.Content<M>, caption?: Children<M>) =>
	h.div
		.class("space-y-0.5")
		.children(
			Typography(h, { size: "3xs", tone: "muted" }).children(label),
			value,
			caption === undefined ? [] : [Typography(h, { size: "3xs", tone: "muted" }).children(caption)],
		)

/** Accent bar and title on the left, actions on the right. */
export const DetailPanelHeader = <M>(
	h: Html.H<M>,
	accentColor: string,
	title: Children<M>,
	actions: Children<M>,
) =>
	HStack(h, { align: "center", justify: "between", className: stripClass("header", "shrink-0") }).children(
		HStack(h, { gap: "2", shrink: true }).children(
			h.div
				.class("w-[3px] h-[18px] rounded-sm shrink-0")
				.attr("style", styleText({ backgroundColor: accentColor })),
			title,
		),
		HStack(h, { gap: "2", className: "shrink-0" }).children(actions),
	)

/** A tag such as a branch's "prod" or an origin scheme. */
export const TagBadge = <M>(h: Html.H<M>, children: Children<M>) =>
	Badge(h, { variant: "tag", className: "shrink-0 font-semibold" }).children(children)

/** `EdgeRow`: one caller or dependency, its call rate and error rate. */
export const EdgeRow = <M>(
	h: Html.H<M>,
	options: Readonly<{
		service: string
		/** The row's name and bar color when it is not a service (a database). */
		label?: string
		color?: string
		/** Where the name links: the peer's own page. */
		href?: string
		edge: EdgeLike
		durationSeconds: number
		unit: string
		highlightError?: boolean
		explainSampling?: boolean
	}>,
) => {
	const { edge } = options
	const safeDuration = Num.ReducerMax.combine(options.durationSeconds, 1)
	const reqPerSec = Num.divideUnsafe(
		edge.hasSampling ? edge.estimatedCallCount : edge.callCount,
		safeDuration,
	)
	const isError = options.highlightError === true && errorRateLevel(edge.errorRate) === "crit"
	const title =
		options.explainSampling === true && edge.hasSampling
			? `Estimated ×${edge.samplingWeight.toFixed(0)} from ${formatRate(Num.divideUnsafe(edge.callCount, safeDuration))} traced req/s`
			: undefined
	const name = HStack(h, { gap: "1.5", shrink: true }).children(
		h.div
			.class("w-[3px] h-3.5 rounded-sm shrink-0")
			.attr("style", styleText({ backgroundColor: options.color ?? getServiceColor(options.service) })),
		Typography(h, { tone: "foreground", truncate: true }).children(options.label ?? options.service),
	)
	return h.div
		.class(
			cn(
				"flex items-center justify-between px-2.5 py-2 rounded-md border text-xs",
				isError ? "bg-severity-error/[0.04] border-severity-error/[0.12]" : "bg-card border-border",
			),
		)
		.attr("title", title)
		.key(options.service)
		.children(
			options.href === undefined
				? name
				: TextLink(h, { href: options.href, tone: "inherit", className: "min-w-0" }).children(name),
			HStack(h, { gap: "2", align: "center", className: "shrink-0 text-3xs" }).children(
				Typography(h, { tone: "muted", numeric: true }).children(
					sampled(edge.hasSampling, formatRate(reqPerSec)),
					" ",
					options.unit,
				),
				h.span
					.class(cn(typographyClass({ numeric: true }), errorRateClass(edge.errorRate)))
					.children(formatErrorRate(edge.errorRate)),
			),
		)
}
