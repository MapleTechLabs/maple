// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule page's header: its title, state and silence, the time controls and the actions on it. */
import type { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import type { V2AlertSilence } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { anomalyScopeSummary } from "@maple/web-data/alerts/anomaly-rule"
import { comparatorLabels, formatSignalValue, signalLabels } from "@maple/web-data/alerts/form-utils"
import { incidentGroup } from "@maple/web-data/alerts/incident-timeline"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { activeSilenceFor } from "../../../../page/alerts/shared/silences"
import { createHref } from "../../../../page/kit/alert-links"
import { LONG_RANGE_PRESET_VALUES } from "../../../../page/kit/time-range-picker"
import type { AlertRuleSearch } from "../../../../route/search"
import { AlertSeverityBadge, AlertStatusBadge } from "../../../kit/AlertMarks"
import { DetailTitle } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { SilenceBadge, SilenceButton, SilenceCheckFailed } from "../../../kit/SilenceMarks"
import { TimeControls } from "../../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../../kit/TimeRangePicker"
import { RuleMessage as Msg } from "./messages"
import { DEFAULT_PRESET } from "./state"

type H = Html.H<Msg>

export const ruleSubtitle = (rule: AlertRuleDocument): string => {
	// An anomaly rule has no threshold or window: what it pages on is the whole story.
	if (rule.signalType === "anomaly") return `Pages on anomalies in ${anomalyScopeSummary(rule)}`
	const tiers = Arr.join(
		Arr.map(rule.thresholds, (tier) =>
			rule.thresholds.length > 1
				? `${tier.severity} ${formatSignalValue(rule.signalType, tier.value)}`
				: formatSignalValue(rule.signalType, tier.value),
		),
		", ",
	)
	return `${signalLabels[rule.signalType]} ${comparatorLabels[rule.comparator]} ${tiers} over ${rule.windowMinutes}min${rule.serviceNames?.length > 0 ? ` on ${Arr.join(rule.serviceNames, ", ")}` : ""}${rule.environments?.length > 0 ? ` in ${Arr.join(rule.environments, ", ")}` : ""}${rule.excludeServiceNames?.length > 0 ? ` (excl. ${Arr.join(rule.excludeServiceNames, ", ")})` : ""}`
}

/** The silence over the whole rule, or else over one open incident's group (named in the badge). */
const ruleSilence = (
	silences: ReadonlyArray<V2AlertSilence>,
	rule: AlertRuleDocument,
	openIncidents: ReadonlyArray<AlertIncidentDocument>,
	nowMs: number,
): Option.Option<{ readonly silence: V2AlertSilence; readonly group: string | null }> =>
	Option.orElse(
		Option.map(activeSilenceFor(silences, rule, null, nowMs), (silence) => ({ silence, group: null })),
		() =>
			Arr.head(
				Arr.flatMap(openIncidents, (incident) =>
					Option.toArray(
						Option.map(
							activeSilenceFor(
								silences,
								rule,
								incident.groupKey,
								nowMs,
								incident.labels ?? null,
							),
							(silence) => ({ silence, group: incidentGroup(incident) }),
						),
					),
				),
			),
	)

export type HeaderInputs = Readonly<{
	rule: AlertRuleDocument
	incidents: ReadonlyArray<AlertIncidentDocument>
	/** `null` when the silences could not be read. */
	silences: ReadonlyArray<V2AlertSilence> | null
	nowMs: number
	timeZone: string
}>

export const RuleTitle = (h: H, inputs: HeaderInputs) => {
	const { rule } = inputs
	const openIncidents = Arr.filter(inputs.incidents, (i) => i.status === "open")
	const isFiring = openIncidents.length > 0
	return DetailTitle(h, {
		kind: ["Alert rule"],
		title: [rule.name],
		meta: [
			...Arr.map(rule.thresholds, (tier) => AlertSeverityBadge(h, tier.severity)),
			isFiring
				? AlertStatusBadge(
						h,
						Arr.every(openIncidents, (i) => i.holdReason != null) ? "held" : "firing",
					)
				: AlertStatusBadge(h, rule.enabled ? "ok" : "disabled"),
			...(inputs.silences === null
				? [SilenceCheckFailed(h)]
				: Option.toArray(
						Option.map(
							ruleSilence(inputs.silences, rule, openIncidents, inputs.nowMs),
							({ silence, group }) =>
								SilenceBadge(h, silence, inputs.nowMs, inputs.timeZone, group),
						),
					)),
			Typography(h, { size: "sm", tone: "muted" }).children(ruleSubtitle(rule)),
		],
	})
}

export type ActionsInputs = Readonly<{
	rule: AlertRuleDocument
	search: typeof AlertRuleSearch.Type
	window: Readonly<{ startTime: string; endTime: string }> | null
	isReloading: boolean
	grants: ReadonlyArray<Policy.Permission>
}>

export const RuleActions = (h: H, inputs: ActionsInputs) => {
	const search = inputs.search
	return HStack(h, { gap: "2" }).children(
		TimeControls(h, {
			search,
			defaultPreset: DEFAULT_PRESET,
			window: inputs.window,
			onReset: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
			isReloading: inputs.isReloading,
			trigger: (label) =>
				TimeRangePicker(h, {
					props: {
						id: "alert-rule-time-picker",
						label,
						selectedPreset:
							search.timePreset ??
							(search.startTime === undefined ? DEFAULT_PRESET : undefined),
						presets: LONG_RANGE_PRESET_VALUES,
					},
					onEmit: (event) =>
						TimeRangePickerEvents.match(event, {
							PickedRange: ({ patch }) => Msg.PickedTimeRange({ patch }),
							RejectedRange: ({ maxRangeSeconds }) =>
								Msg.RejectedTimeRange({ maxRangeSeconds }),
						}),
				}),
		}),
		GatedControl(h, { grants: inputs.grants }, "alerts:manage", (isDisabled) =>
			SilenceButton(h, Msg.ClickedSilence(), isDisabled),
		),
		LinkButton(h, { variant: "outline", size: "sm", href: createHref({ ruleId: inputs.rule.id }) }, [
			Icon(h, "PencilIcon"),
			"Edit rule",
		]),
	)
}
