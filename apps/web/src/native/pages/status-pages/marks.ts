// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Small status page marks (Effect UI) shared by the list and the editor. */
import type { V2StatusPageIncident } from "@maple/domain/http/v2"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Timestamp } from "@maple/views/kit/Timestamp"

/**
 * "Oct 28, 14:00 to 16:00" in the viewer's zone: the maintenance window, or when an incident
 * started and ended ("Since Oct 28, 14:00" while open). As `editor/view-panel`'s `windowLine`.
 */
export const WindowLine = <M>(
	h: Html.H<M>,
	incident: V2StatusPageIncident,
	timeZone: string,
): ReadonlyArray<View.Content<M> | string> | null => {
	const at = (value: string) =>
		Timestamp(h, {
			value,
			timeZone,
			label: formatTimestampInTimezone(value, { timeZone, style: "range" }),
		})
	if (incident.kind === "incident")
		return incident.resolved_at === null
			? ["Since ", at(incident.started_at)]
			: [at(incident.started_at), " to ", at(incident.resolved_at)]
	if (incident.scheduled_start === null || incident.scheduled_end === null) return null
	return [at(incident.scheduled_start), " to ", at(incident.scheduled_end)]
}
