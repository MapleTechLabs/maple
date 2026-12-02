// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The notices that lead the SLO page: the burn first, then the spent budget, or that nothing is counted. */
import type { AlertSeverity } from "@maple/domain/http"
import type { V2SloStatus } from "@maple/domain/http/v2"
import { SLO_MIN_TIER_BAD_EVENTS, SLO_MIN_TIER_EVENTS, windowLabel } from "@maple/domain/slo"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Array as Arr, Option } from "effect"
import { incidentHref } from "../../../../page/kit/alert-links"
import {
	budgetNotice,
	burnOf,
	factorOf,
	firingTier,
	formatBurn,
	formatFactor,
	formatWindow,
	hasNoData,
	holdingLine,
	holdingTier,
	holdReason,
	isSpent,
	openBudgetIncident,
	openBurnIncident,
	scopeLine,
	type Slo,
} from "../../../../page/alerts/shared/slo-derive"
import type { H } from "./view-charts"

const IncidentAction = (h: H, incident: Option.Option<AlertIncidentRow>, label: string) =>
	Option.match(incident, {
		onNone: () => null,
		onSome: (row) =>
			AlertAction(h).children(
				LinkButton(h, { size: "sm", variant: "outline", href: incidentHref(row.id) }, [label]),
			),
	})

/** A firing tier leads the page: what burns, at which rates, and the incident it opened. */
const BurnCallout = (h: H, incidents: ReadonlyArray<AlertIncidentRow>, slo: Slo, status: V2SloStatus) => {
	const incident = openBurnIncident(slo, incidents)
	const firing = Option.map(firingTier(slo, status), (tier) =>
		Alert(h, { variant: tier.severity === "critical" ? "crit" : "warn" }).children(
			Icon(h, "FireIcon"),
			AlertTitle(h).children(
				`Burning the error budget at ${formatBurn(burnOf(status, tier.longWindowMinutes))} over ${windowLabel(tier.longWindowMinutes)}`,
			),
			AlertDescription(h).children(
				`At this rate the ${slo.window_days}-day budget runs out early. The ${tier.severity} tier fires at ${formatFactor(factorOf(slo, tier))} over both ${windowLabel(tier.longWindowMinutes)} and ${windowLabel(tier.shortWindowMinutes)}.`,
			),
			IncidentAction(h, incident, "Open incident"),
		),
	)
	// An outage empties the short window: the tier holds, so the open incident leads the page.
	const holding = Option.flatMap(holdingTier(slo, status), (tier) =>
		Option.map(incident, (row) => {
			const reason = holdReason(status, tier)
			return Alert(h, { variant: row.severity === "critical" ? "crit" : "warn" }).children(
				Icon(h, "FireIcon"),
				AlertTitle(h).children(holdingLine(tier, reason)),
				AlertDescription(h).children(
					reason === "no-events"
						? `The ${tier.severity} tier cannot judge the burn without events, so it neither fires nor resolves. Check whether ${slo.service_name} is down or has stopped reporting.`
						: `The ${tier.severity} tier needs ${SLO_MIN_TIER_EVENTS} events and ${SLO_MIN_TIER_BAD_EVENTS} bad ones in ${windowLabel(tier.longWindowMinutes)} to judge the burn. On fewer it neither fires nor resolves.`,
				),
				IncidentAction(h, incident, "Open incident"),
			)
		}),
	)
	return Option.orElse(firing, () => holding)
}

/** A spent budget is a standing warning of its own beside any burn: calmer, with its own incident. */
const BudgetCallout = (h: H, incidents: ReadonlyArray<AlertIncidentRow>, slo: Slo, status: V2SloStatus) => {
	const incident = openBudgetIncident(slo, incidents)
	if (Option.isNone(incident) && !isSpent(slo, status)) return Option.none()
	const notice = budgetNotice(slo, status)
	return Option.some(
		Alert(h, { variant: "warn" }).children(
			Icon(h, "AlertWarningIcon"),
			AlertTitle(h).children(notice.title),
			AlertDescription(h).children(notice.description),
			IncidentAction(h, incident, "Open budget incident"),
		),
	)
}

/** No events at all: say which filter to check, instead of figures that read as healthy. */
const NoDataCallout = (h: H, slo: Slo, status: V2SloStatus) =>
	hasNoData(status)
		? Option.some(
				Alert(h, {}).children(
					Icon(h, "CircleInfoIcon"),
					AlertTitle(h).children(`No events in the last ${formatWindow(slo.window_days)}`),
					AlertDescription(h).children(
						`No entry-point spans from ${scopeLine(slo)} were counted, so there is no SLI or budget to show. Check the service and the environments: environments are free text, so prod does not match production.`,
					),
				),
			)
		: Option.none()

export const Callouts = (h: H, incidents: ReadonlyArray<AlertIncidentRow>, slo: Slo, status: V2SloStatus) =>
	Arr.getSomes([
		BurnCallout(h, incidents, slo, status),
		BudgetCallout(h, incidents, slo, status),
		NoDataCallout(h, slo, status),
	])

/** The header's severity: the firing tier, or the open burn incident's while a tier holds it open. */
export const headerSeverity = (
	slo: Slo,
	status: V2SloStatus | null,
	incidents: ReadonlyArray<AlertIncidentRow>,
): Option.Option<AlertSeverity> =>
	Option.flatMap(Option.fromNullishOr(status), (current) =>
		Option.orElse(
			Option.map(firingTier(slo, current), (tier) => tier.severity),
			() =>
				Option.flatMap(holdingTier(slo, current), () =>
					Option.map(openBurnIncident(slo, incidents), (row) =>
						row.severity === "critical" ? "critical" : "warning",
					),
				),
		),
	)
