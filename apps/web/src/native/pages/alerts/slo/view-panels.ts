// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Beside the charts: each window's burn and each tier's verdict, alerting, and the SLO's incidents. */
import type { AlertSeverity } from "@maple/domain/http"
import type { V2SloStatus } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { SLO_BURN_WINDOWS_MINUTES, windowLabel } from "@maple/domain/slo"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { makeClientErrorBody } from "@maple/web-data/lib/error-messages"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule.helpers"
import { Array as Arr, Option, String as Str } from "effect"
import { incidentHref } from "../../../../page/kit/alert-links"
import { ALERT_SEVERITY_LABEL } from "../../../../page/alerts/shared/badges"
import {
	burnOf,
	burnTone,
	factorOf,
	formatBurn,
	formatEventCount,
	formatFactor,
	holdingLine,
	holdReason,
	isBudgetIncidentRow,
	isCapped,
	maxBurnLine,
	type Slo,
	sloIncidents,
	type TierReading,
	tierStates,
} from "../../../../page/alerts/shared/slo-derive"
import { toneText } from "../../../../page/alerts/shared/slo-view"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { GatedSwitch } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SloMessage as Msg } from "./messages"
import type { H, SloView } from "./view-charts"

const INCIDENT_ROWS = 5

const TIER_ROLE = { critical: "pages", warning: "opens a ticket" } as const satisfies Record<
	AlertSeverity,
	string
>

const BurnWindowRow = (h: H, slo: Slo, status: V2SloStatus, minutes: number) => {
	const rate = burnOf(status, minutes)
	const window = Arr.findFirst(status.burn_windows, (entry) => entry.window_minutes === minutes)
	return h.div
		.key(String(minutes))
		.class(stripClass("row"))
		.children(
			HStack(h, { gap: "3", justify: "between" }).children(
				Typography(h, { size: "sm" }).children(`Last ${windowLabel(minutes)}`),
				HStack(h, { gap: "3" }).children(
					Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
						Option.match(window, {
							onNone: () => "–",
							onSome: (entry) => formatEventCount(entry.total_events),
						}),
					),
					Typography(h, {
						size: "sm",
						numeric: true,
						weight: "medium",
						tone: toneText(burnTone(slo, rate)),
					}).children(formatBurn(rate)),
				),
			),
		)
}

/** "Would fire" while both windows burn, "Holding" on nothing or too little to judge, else "Quiet". */
const TierVerdict = (h: H, reading: TierReading) => {
	const { tier, state } = reading
	if (state === "clear") return Typography(h, { size: "xs", tone: "muted" }).children("Quiet")
	const isCritical = tier.severity === "critical"
	return HStack(h, { gap: "1.5", as: "span", className: "shrink-0" }).children(
		StatusDot(h, { tone: state === "hold" ? "neutral" : isCritical ? "crit" : "warn" }),
		Typography(h, {
			size: "xs",
			weight: "medium",
			tone: state === "hold" ? "soft" : isCritical ? "error" : "warning",
		}).children(state === "hold" ? "Holding" : "Would fire"),
	)
}

/** What a tier reads now and when it fires; a capped factor says what lowered it. */
const tierLine = (slo: Slo, status: V2SloStatus, reading: TierReading): string => {
	const { tier, state } = reading
	if (state === "hold") return `${holdingLine(tier, holdReason(status, tier))}.`
	const long = `${windowLabel(tier.longWindowMinutes)} at ${formatBurn(burnOf(status, tier.longWindowMinutes))}`
	const short = `${windowLabel(tier.shortWindowMinutes)} at ${formatBurn(burnOf(status, tier.shortWindowMinutes))}`
	const fires = `${ALERT_SEVERITY_LABEL[tier.severity]} ${TIER_ROLE[tier.severity]} when both reach ${formatFactor(factorOf(slo, tier))}`
	return isCapped(slo, tier)
		? `${long}, ${short}. ${fires}, not ${formatFactor(tier.factor)}: ${Str.uncapitalize(maxBurnLine(slo))}.`
		: `${long}, ${short}. ${fires}.`
}

const TierRow = (h: H, slo: Slo, status: V2SloStatus, reading: TierReading) => {
	const { tier } = reading
	return h.div
		.key(`${tier.severity}-${tier.longWindowMinutes}`)
		.class(stripClass("row"))
		.children(
			VStack(h, { gap: "1.5" }).children(
				HStack(h, { gap: "2", justify: "between" }).children(
					HStack(h, { gap: "2" }).children(
						AlertSeverityBadge(h, tier.severity),
						Typography(h, { size: "xs", tone: "muted" }).children(
							`${formatFactor(factorOf(slo, tier))} over ${windowLabel(tier.longWindowMinutes)} and ${windowLabel(tier.shortWindowMinutes)}`,
						),
					),
					TierVerdict(h, reading),
				),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					tierLine(slo, status, reading),
				),
			),
		)
}

/** Each window's burn rate, then each tier against its factor for this target and whether it would fire. */
export const BurnPanel = (h: H, v: SloView) => {
	const status = v.status._tag === "Loaded" ? v.status.value : null
	return Panel(h)
		.attr("aria-label", "Burn rate")
		.children(
			PanelHeader(h, { title: "Burn rate" }),
			status !== null
				? h.div.children(
						...Arr.map(SLO_BURN_WINDOWS_MINUTES, (minutes) =>
							BurnWindowRow(h, v.slo, status, minutes),
						),
						...Arr.map(tierStates(v.slo, status), (state) => TierRow(h, v.slo, status, state)),
					)
				: v.status._tag === "Failed"
					? EmptyMessage(h, { className: "px-4 py-6" }).children("No burn rates without the status")
					: PanelBody(h).children(ChartSkeleton(h, "bar")),
		)
}

const destinationNames = (v: SloView, ids: ReadonlyArray<string>): string => {
	if (ids.length === 0) return "Nobody, the incident still opens in the inbox"
	const fallback = v.destinations === null ? "Destination" : "Unavailable destination"
	return Arr.join(
		Arr.map(ids, (id) =>
			Option.getOrElse(
				Option.map(
					Arr.findFirst(v.destinations ?? [], (row) => row.id === id),
					(row) => row.name,
				),
				() => fallback,
			),
		),
		", ",
	)
}

const TierDestinations = (h: H, label: string, names: string) =>
	h.div
		.class(stripClass("row"))
		.children(
			VStack(h, { gap: "0.5" }).children(
				Typography(h, { size: "xs", tone: "muted" }).children(label),
				Typography(h, { size: "sm" }).children(names),
			),
		)

/** Whether the burn-rate alert runs, with its switch for managers, and who each tier notifies. */
export const AlertingPanel = (h: H, v: SloView) => {
	const { slo } = v
	const grants = { grants: v.grants }
	return Panel(h)
		.attr("aria-label", "Alerting")
		.children(
			PanelHeader(h, {
				title: "Alerting",
				action: HStack(h, { gap: "2" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children(
						slo.alerting.enabled ? "On" : "Off",
					),
					...GatedSwitch(
						h,
						grants,
						"slos:manage",
						SwitchControl(h, {
							id: "slo-alerting",
							inputId: "slo-alerting-input",
							isChecked: slo.alerting.enabled,
							isDisabled: !Policy.can(v.grants, "slos:manage") || v.model.isTogglingAlerting,
							ariaLabel: "Burn-rate alerting",
							onToggle: Msg.ClickedToggleAlerting(),
						}),
					),
				),
			}),
			...(slo.alerting.enabled
				? [
						TierDestinations(
							h,
							"Critical notifies",
							destinationNames(v, slo.alerting.critical_destination_ids),
						),
						TierDestinations(
							h,
							"Warning notifies",
							destinationNames(v, slo.alerting.warning_destination_ids),
						),
					]
				: [
						EmptyMessage(h, { className: "px-4 py-4" }).children(
							"Burn-rate alerts are off: no incident opens however fast the budget burns",
						),
					]),
		)
}

/** A burn incident reads "Open" in red; the spent-budget one names itself and stays amber. */
const IncidentRow = (h: H, row: AlertIncidentRow, nowMs: number, timeZone: string) => {
	const isOpen = row.status === "open"
	const isBudget = isBudgetIncidentRow(row)
	return ListRow(h, {
		href: incidentHref(row.id),
		divided: true,
		density: "compact",
		leading: StatusDot(h, { tone: isOpen ? (isBudget ? "warn" : "crit") : "neutral" }),
		title: isBudget ? (isOpen ? "Budget spent" : "Budget spent, resolved") : isOpen ? "Open" : "Resolved",
		meta: RelativeTime(h, {
			value: toEpochMs(row.first_triggered_at),
			nowMs,
			timeZone,
			prefix: "Opened",
		}),
		trailing: AlertSeverityBadge(h, row.severity === "critical" ? "critical" : "warning"),
	}).key(row.id)
}

/** `SyncUnavailable`: the incidents stream stopped before its first answer. */
const SYNC_UNAVAILABLE = makeClientErrorBody({
	_tag: "@maple/web/errors/SyncUnavailable",
	code: "sync_unavailable",
	title: "Couldn't load incidents",
	message: "Live sync is unavailable.",
	retryable: false,
	recovery: "retry",
})

/** The incidents of the SLO's burn-rate rule, newest first, each linking to its page. */
export const IncidentsPanel = (h: H, v: SloView) => {
	const rows = sloIncidents(v.slo, v.incidents ?? [])
	return Panel(h)
		.attr("aria-label", "Incidents")
		.children(
			PanelHeader(h, { title: "Incidents" }),
			v.incidents === null
				? v.isIncidentsUnavailable
					? ErrorState(h, {
							failure: SYNC_UNAVAILABLE,
							title: "Couldn't load incidents",
							onRetry: Msg.ClickedRetryIncidents(),
							className: "py-8",
						})
					: PanelBody(h).children(ChartSkeleton(h, "bar"))
				: rows.length === 0
					? EmptyMessage(h, { className: "px-4 py-4" }).children(
							v.slo.alerting.enabled ? "No incidents yet" : "No incidents: alerting is off",
						)
					: h.div.children(
							...Arr.map(Arr.take(rows, INCIDENT_ROWS), (row) =>
								IncidentRow(h, row, v.model.nowMs ?? 0, v.timeZone),
							),
						),
		)
}
