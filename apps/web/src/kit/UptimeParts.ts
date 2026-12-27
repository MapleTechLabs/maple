import type { Html } from "effect/ui/html"
import { medianOf } from "@maple/ui/lib/number"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { PanelBody } from "@maple/views/kit/Panel"
import { timestampTrigger, type TriggerAttributes } from "@maple/views/kit/TooltipTrigger"
import { classifyDay, type StatusPageDayBar } from "@maple/domain/status-page"
import { Number as Num, Array as Arr } from "effect"
import {
	checkHealth,
	displayStatus,
	type RecentCheck,
	STATUS_TONE,
	statusLabel,
	type UptimeMonitor,
} from "./uptime/derive"
import { CHECK_HEALTH_FILL, DAY_FILL, dayTitle } from "./uptime/view"

// The uptime marks a service's Uptime card draws (Effect UI), as `page/kit/uptime/view`: the status
// chip, the recent-checks strip and the panel body's inset.

/** A heartbeat's last ping as its line's tooltip; other monitors have no time on that line. */
export const pingTrigger = (
	monitor: UptimeMonitor,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
): TriggerAttributes =>
	monitor.config.type === "heartbeat" && monitor.state.last_ping_at !== null
		? timestampTrigger({ epochMs: toEpochMs(monitor.state.last_ping_at), ...clock })
		: {}

/** The status badge, sentence case ("Down 6m", "Paused"), in the same tinted chip as other status badges. */
export const UptimeStatusChip = <M>(h: Html.H<M>, monitor: UptimeMonitor, nowMs: number) => {
	const tone = STATUS_TONE[displayStatus(monitor)]
	return Badge(h, { variant: tone === "neutral" ? "muted" : tone }).children(statusLabel(monitor, nowMs))
}

/** One bar per check, oldest first, filled by `checkHealth`; an empty slot is muted. */
export const RecentChecksStrip = <M>(
	h: Html.H<M>,
	options: Readonly<{
		recent: ReadonlyArray<RecentCheck>
		slots?: number | undefined
		isMuted?: boolean | undefined
		className?: string | undefined
	}>,
) => {
	const slots = options.slots ?? 40
	const recent = options.recent.slice(-slots)
	const padding = Num.ReducerMax.combine(0, Num.subtract(slots, recent.length))
	const passed = Arr.filter(recent, (check) => check.ok).length
	const medianMs = medianOf(
		Arr.flatMap(recent, (check) => (check.duration_ms === null ? [] : [check.duration_ms])),
	)
	const label = recent.length === 0 ? "No checks yet" : `${passed} of ${recent.length} recent checks passed`
	return h.div
		.attrs({
			role: "img",
			"aria-label": label,
			title: label,
			class: cn("flex h-5 items-stretch gap-px", options.className),
		})
		.children(
			Array.from({ length: padding }, (_, index) =>
				h.span.key(`pad-${index}`).class("w-1 min-w-0 flex-1 rounded-2xs bg-muted"),
			),
			Arr.map(recent, (check, index) =>
				h.span.key(`${check.at}-${index}`).class(
					cn(
						"w-1 min-w-0 flex-1 rounded-2xs",
						options.isMuted === true
							? "bg-muted"
							: CHECK_HEALTH_FILL[
									checkHealth(
										{
											total: 1,
											failed: check.ok ? 0 : 1,
											latencyMs: check.duration_ms,
										},
										medianMs,
									)
								],
					),
				),
			),
		)
}

/** `PanelBody` with the inset the uptime panels' rows use. */
export const UptimePanelBody = <M>(h: Html.H<M>) => PanelBody(h, "px-4 py-3")

/** One bar per UTC day, oldest first, coloured by `classifyDay`: a status page component's daily uptime. */
export const UptimeDaysStrip = <M>(
	h: Html.H<M>,
	options: Readonly<{
		days: ReadonlyArray<StatusPageDayBar>
		label: string
		className?: string | undefined
	}>,
) =>
	h.div
		.attrs({
			role: "img",
			"aria-label": options.label,
			class: cn("flex h-5 items-stretch gap-px", options.className),
		})
		.children(
			Arr.map(options.days, (day) =>
				h.span.key(day.day).attrs({
					title: dayTitle(day),
					class: cn("min-w-0 flex-1 rounded-2xs", DAY_FILL[classifyDay(day)]),
				}),
			),
		)
