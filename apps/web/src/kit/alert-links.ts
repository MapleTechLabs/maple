import { AlertRuleId, type ErrorIssueId } from "@maple/domain/http"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatWarehouseDateTime } from "@maple/query-client"
import { Number as Num, Option, Schema } from "effect"
import { alertsSectionRoute, AppRoute, hrefOf } from "../route/index"
import type { AlertRuleSearch, AlertsCreateSearch, AlertsHubSearch, AlertsTab } from "../route/search"

const decodeRuleId = Schema.decodeUnknownOption(AlertRuleId)

// URLs into the alerts pages: a rule, an incident, a hub tab with its filters and the create page.

/** A rule's page. Derived rows carry the id as a plain string; one that is not a rule id links home. */
export const ruleHref = (rawRuleId: string, search: typeof AlertRuleSearch.Type = {}): string =>
	Option.match(decodeRuleId(rawRuleId), {
		onNone: () => hrefOf(AppRoute.Alerts({ search: {} })),
		onSome: (ruleId) => hrefOf(AppRoute.AlertRule({ ruleId, search })),
	})

export const incidentHref = (incidentId: string): string =>
	hrefOf(AppRoute.AlertIncident({ incidentId, search: {} }))

const ISSUE_PAD_MS = 1_800_000

/**
 * An error issue over the time its incident ran, half an hour to each side: on the page's own window
 * an incident of last week shows an issue with no events. An open one ends at its last trigger.
 */
export const incidentIssueHref = (
	issueId: ErrorIssueId,
	incident: Readonly<{ firstTriggeredAt: string; lastTriggeredAt: string; resolvedAt: string | null }>,
): string =>
	hrefOf(
		AppRoute.ErrorIssue({
			issueId,
			search: {
				startTime: formatWarehouseDateTime(
					Num.subtract(toEpochMs(incident.firstTriggeredAt), ISSUE_PAD_MS),
				),
				endTime: formatWarehouseDateTime(
					incident.resolvedAt === null
						? toEpochMs(incident.lastTriggeredAt)
						: Num.sum(toEpochMs(incident.resolvedAt), ISSUE_PAD_MS),
				),
			},
		}),
	)

/** A hub section's URL with the hub's filters; the Inbox by default. */
export const alertsHref = (search: typeof AlertsHubSearch.Type, tab: AlertsTab = "inbox"): string =>
	hrefOf(alertsSectionRoute(tab, search))

export const createHref = (search: typeof AlertsCreateSearch.Type): string =>
	hrefOf(AppRoute.AlertsCreate({ search }))
