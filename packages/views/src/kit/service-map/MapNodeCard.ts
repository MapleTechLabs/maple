// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { ServiceIdentity } from "@maple/domain/service-identity"
import { formatErrorRate, formatLatency } from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { cn } from "@maple/ui/lib/utils"
import { errorRateClass, FRAMEWORK_ICON } from "../../service-map/map/node-card"
import { Eyebrow } from "../Eyebrow"
import { Icon } from "../Icon"
import { Pressable } from "../Pressable"
import { VStack } from "../Stack"

// The node cards' shared pieces (Effect UI), as `service-map/map/node-card`; its tables stay there.

/** The framework's brand mark, when the kit has one; empty otherwise. */
export const FrameworkIcon = <M>(
	h: Html.H<M>,
	identity: ServiceIdentity | undefined,
	size: number,
): ReadonlyArray<View.Content<M>> => {
	const name =
		identity === undefined || identity.framework === null ? null : FRAMEWORK_ICON[identity.framework]
	return name === null ? [] : [Icon(h, name, { size, className: "shrink-0 text-foreground-subtle" })]
}

/** A bare tooltip trigger button around the trigger content, without a popup. */
export const CardTooltipTrigger = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M>>) =>
	Pressable(h, { className: "cursor-default" })
		.attrs({ "data-base-ui-tooltip-trigger": "", "data-slot": "tooltip-trigger" })
		.children(children)

/** One labelled figure on a card: a mono eyebrow over the value. */
export const MetricCell = <M>(h: Html.H<M>, label: string, value: string, valueClassName?: string) =>
	VStack(h, { className: "gap-px" }).children(
		Eyebrow(h, { variant: "mono", className: "text-4xs" }, [label]),
		h.span
			.class(cn("text-2xs font-medium tabular-nums text-secondary-foreground", valueClassName))
			.children(value),
	)

export const AvgCell = <M>(h: Html.H<M>, avgLatencyMs: number) =>
	MetricCell(h, "avg", formatLatency(avgLatencyMs), latencyToneClass(avgLatencyMs, "avg"))

export const ErrCell = <M>(h: Html.H<M>, errorRate: number) =>
	MetricCell(h, "err%", formatErrorRate(errorRate), errorRateClass(errorRate))
