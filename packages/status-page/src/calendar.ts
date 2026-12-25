import { foldIcsLine, icsDateTime, icsText } from "@maple/alerting-core/oncall-ics"
import type { StatusPagePublicSnapshot, StatusPageSnapshotIncident } from "@maple/domain/status-page"
import { Array as Arr } from "effect"
import { pageTitle } from "./format"

export const CALENDAR_PATH = "/calendar.ics"

const CRLF = "\r\n"

const eventLines = (
	snapshot: StatusPagePublicSnapshot,
	incident: StatusPageSnapshotIncident,
	start: number,
	pageUrl: string,
): ReadonlyArray<string> => [
	"BEGIN:VEVENT",
	// The same id on every render: a calendar moves the event it holds when the work is rescheduled.
	`UID:${snapshot.pageId}-${incident.id}@maple.dev`,
	// Moves with every publish, so a calendar takes new dates even when no update was posted with them.
	`DTSTAMP:${icsDateTime(snapshot.generatedAt)}`,
	`DTSTART:${icsDateTime(start)}`,
	...(incident.scheduledEnd === null ? [] : [`DTEND:${icsDateTime(incident.scheduledEnd)}`]),
	`SUMMARY:${icsText(`${snapshot.page.name}: ${incident.title}`)}`,
	`URL:${pageUrl}/#incident-${incident.id}`,
	// Shown as free time: someone else's maintenance is not a meeting.
	"TRANSP:TRANSPARENT",
	"END:VEVENT",
]

/**
 * The page's planned maintenance as an iCalendar feed, or only the one `incidentId` names.
 * `null` when that is no maintenance on this page with a start.
 */
export const renderMaintenanceCalendar = (
	snapshot: StatusPagePublicSnapshot,
	pageUrl: string,
	incidentId: string | null,
): string | null => {
	const events = Arr.flatMap(snapshot.incidents, (incident) =>
		incident.kind === "maintenance" &&
		incident.scheduledStart !== null &&
		(incidentId === null || incident.id === incidentId)
			? [eventLines(snapshot, incident, incident.scheduledStart, pageUrl)]
			: [],
	)
	if (incidentId !== null && events.length === 0) return null
	const lines = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Maple//Status page//EN",
		"CALSCALE:GREGORIAN",
		"METHOD:PUBLISH",
		`X-WR-CALNAME:${icsText(pageTitle(snapshot.page.name))}`,
		"REFRESH-INTERVAL;VALUE=DURATION:PT1H",
		"X-PUBLISHED-TTL:PT1H",
		...Arr.flatten(events),
		"END:VCALENDAR",
	]
	return `${Arr.join(Arr.map(lines, foldIcsLine), CRLF)}${CRLF}`
}
