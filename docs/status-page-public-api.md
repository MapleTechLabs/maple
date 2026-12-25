# Status page public API

Every public status page serves JSON next to its HTML, on its Maple address and its custom
domain alike. The status Worker (`apps/status`) renders both from the published snapshot, with
no call into Maple. Responses carry `access-control-allow-origin: *` and the page's cache
(`max-age=15`, stale for a day if the Worker errors).

## `GET /api/v1/status.json`

A statuspage.io-style summary: the overall indicator, each component's status, open incidents
and scheduled maintenance, and `status.delayed` when live checks have stopped.

## `GET /api/v1/uptime.json`

Daily uptime of each component that shows uptime bars on the page. Components without a
monitor, or with uptime hidden, are left out.

| Query       |                                                                                   |
| ----------- | --------------------------------------------------------------------------------- |
| `days`      | Days back from today (UTC), 1 to 365. Default 90, the page's window.              |
| `component` | One component's id (as in `status.json`); 404 when no component with bars has it. |

```json
{
	"page": {
		"id": "…",
		"name": "Acme",
		"url": "https://acme.example",
		"status_url": "https://status.acme.com",
		"time_zone": "Etc/UTC"
	},
	"days": 90,
	"components": [
		{
			"id": "…",
			"name": "API",
			"group": "Platform",
			"uptime_percent": 99.9712,
			"days": [{ "date": "2026-11-10", "uptime_percent": 100, "status": "operational" }]
		}
	],
	"generated_at": "2026-11-11T14:05:00.000Z"
}
```

Uptime is the share of checks that neither failed nor ran while the monitor was down (per day,
the larger of the two counts), floored to 4 decimals, so a day with any failed check or downtime
never reads 100. `uptime_percent` is `null` and `status` is `no_data`
for a day without checks and no incident; `status` is otherwise `operational`, `maintenance`,
`degraded` or `down`, by the same rule as the page's bars (`classifyDay` in
`@maple/domain/status-page`): an incident or maintenance naming the component sets the day,
otherwise downtime of 1% of the day's checks is `down`, and shorter downtime or 5% of checks
failing is `degraded`. A bad `days` is a 400 with `{ "error": "…" }`.

## Other routes

`/badge.svg` (the overall status as a badge), `/feed.atom` and `/feed.rss` (incidents and
maintenance), `/calendar.ics` (planned maintenance as iCalendar, one of it with `?incident=<id>`).
