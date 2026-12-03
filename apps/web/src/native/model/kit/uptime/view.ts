import { TONE_FILL } from "@maple/ui/lib/tone"
import { type CheckHealth, formatDaysUptime } from "./derive"
import { type StatusPageDayBar, type StatusPageDayState } from "@maple/domain/status-page"

/** Fill per check health: green fading as checks slow, amber when slow or partly failing, red when failing. */
export const CHECK_HEALTH_FILL = {
	fast: TONE_FILL.ok,
	slower: "bg-severity-info/60",
	slow: "bg-severity-warn/55",
	someFailed: TONE_FILL.warn,
	mostlyFailed: TONE_FILL.crit,
	none: "bg-muted",
} satisfies Record<CheckHealth, string>

/** Fill per day by `classifyDay` from the checks only: unlike the public page, incidents are not marked here. */
export const DAY_FILL = {
	ok: TONE_FILL.ok,
	maintenance: TONE_FILL.done,
	degraded: TONE_FILL.warn,
	down: TONE_FILL.crit,
	none: "bg-muted",
} satisfies Record<StatusPageDayState, string>

export const dayTitle = (day: StatusPageDayBar): string => {
	const uptime = formatDaysUptime([day])
	return uptime === null ? `${day.day}: no checks` : `${day.day}: ${uptime} uptime`
}
