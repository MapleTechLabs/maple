// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { httpStatusTone } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { badgeVariants } from "./badge.styles"
import { copyableBadgeStyles } from "./copyable-badge.styles"
import { Badge } from "./Display"
import { Icon } from "./Icon"
import { ServiceLabel } from "./ServiceLabel"
import { tooltipTrigger } from "./TooltipTrigger"

// A trace's id badge, status badge and service pills (Effect UI), as `../ui/trace-badges`.

/** The root's HTTP status toned by class (3xx keeps its own blue), else OK / Error. */
export const TraceStatusBadge = <M>(
	h: Html.H<M>,
	options: Readonly<{
		hasError: boolean
		httpStatusCode?: number | null | undefined
		className?: string | undefined
	}>,
) => {
	const code = options.httpStatusCode
	if (code === undefined || code === null)
		return Badge(h, { variant: options.hasError ? "crit" : "ok", className: options.className }).children(
			options.hasError ? "Error" : "OK",
		)
	const tone = httpStatusTone(code)
	// 3xx has no status tone: it keeps its own blue on the neutral chip.
	const redirect = tone === "neutral" && code >= 300
	return Badge(h, {
		variant: tone !== "neutral" ? tone : redirect ? "secondary" : "ok",
		className: cn(redirect ? "bg-chart-p50/15 text-chart-p50" : undefined, options.className),
	}).children(String(code))
}

const VISIBLE_SERVICES = 3

/** The first three services as pills, then "+N"; `tooltipServices` are what the tooltip lists. */
export const ServicePills = <M>(
	h: Html.H<M>,
	services: ReadonlyArray<string>,
	tooltipServices: ReadonlyArray<string> = services,
) =>
	services.length === 0
		? null
		: h.div
				.attrs({
					class: "flex min-w-0 flex-wrap gap-1",
					"data-base-ui-tooltip-trigger": "",
					"data-slot": "tooltip-trigger",
				})
				.attrs(tooltipTrigger(Arr.join(tooltipServices, "\n")))
				.children(
					Arr.map(Arr.take(services, VISIBLE_SERVICES), (service) =>
						Badge(h, { variant: "outline", className: "max-w-full text-3xs" }).children(
							ServiceLabel(h, { serviceName: service, dot: "sm" }),
						),
					),
					services.length > VISIBLE_SERVICES &&
						Badge(h, { variant: "outline", className: "text-3xs" }).children(
							"+",
							String(Num.subtract(services.length, VISIBLE_SERVICES)),
						),
				)

export type TraceIdBadgeOptions<M> = Readonly<{
	size?: "default" | "lg" | "sm" | undefined
	className?: string | undefined
	/** The page's copy of the id; with it the badge gets its tooltip and click. */
	onCopy?: M | undefined
}>

/** A copyable badge with the id glyph. */
export const TraceIdBadge = <M>(h: Html.H<M>, traceId: string, options: TraceIdBadgeOptions<M> = {}) => {
	const badge = h.button
		.attrs({
			"aria-label": "Copy trace ID",
			class: cn(
				badgeVariants({ variant: "outline", size: options.size ?? "lg" }),
				copyableBadgeStyles,
				cn("gap-1.5 font-mono", options.className),
			),
			"data-base-ui-tooltip-trigger": "",
			"data-slot": "tooltip-trigger",
			type: "button",
		})
		.attrs(options.onCopy === undefined ? {} : tooltipTrigger("Copy trace ID"))
		.children(
			Icon(h, "IdBadgeIcon", { className: "text-muted-foreground" }),
			h.span.class("min-w-0 truncate").children(traceId),
		)
	return options.onCopy === undefined ? badge : badge.on("click", options.onCopy)
}
