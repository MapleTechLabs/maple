// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule's Overview tab: diagnosis, signal (or anomalies), investigation, configuration, checks. */
import type { AlertRuleDocument } from "@maple/domain/http"
import { Cause, Option, Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SIGNAL_SOURCE_LABEL } from "@maple/web-data/alerts/chart-series"
import { ruleToFormState, signalLabels } from "@maple/web-data/alerts/form-utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { previewIssue } from "../../../model/alerts/shared/preview"
import { isRoutingUnknown, routingFlowOf, routingFlowsOfRead } from "../../../model/alerts/flows/routed-by"
import { RoutingUnknownLine } from "../flows/routed-by-view"
import { RuleChart } from "../../../kit/RuleChart"
import { SectionHeading } from "../../../kit/SectionHeading"
import { previewResultState } from "../shared-preview"
import { AnomalyConfiguration, AnomalyIncidentsSection } from "./anomaly"
import { ChecksPanel } from "./checks"
import { Configuration } from "./configuration"
import { DiagnosisPanel } from "./diagnosis"
import { RuleMessage as Msg, type SignalSource } from "./messages"
import type { RuleModel } from "./model"
import { QueryTimeCard } from "./query-time"
import {
	chartChecksOf,
	formatBucketSpan,
	type PageState,
	payloadOf,
	rangeLabelOf,
	timelineRangeOf,
} from "./state"
import type { ViewH } from "./view"

const SIGNAL_SOURCE_DESCRIPTION = new Map<SignalSource, string>([
	["preview", "The rule's query, replayed now over this window."],
	["checks", "What the evaluator actually observed and stored, one point per check."],
])

const SignalSection = (h: ViewH, model: RuleModel, state: PageState, rule: AlertRuleDocument) => {
	const queries = h.queries
	const page = state.page
	const chartChecks = chartChecksOf(rule, page)
	const preview = previewResultState(
		queries.preview,
		Option.isSome(payloadOf(rule, state.window)),
		previewIssue(ruleToFormState(rule)),
	)
	const isPreviewAvailable = Arr.some(preview.preview?.series ?? [], (s) =>
		Arr.some(s.points, (p) => p.value != null),
	)
	const isChecksAvailable = Arr.some(chartChecks, (c) => c.observedValue != null)
	const rangeLabel = rangeLabelOf(h.props.search)
	const railCoverage = `60 buckets · covers all of ${Str.toLowerCase(rangeLabel)}${
		page != null ? ` · ${formatBucketSpan(page.summary.bucketSeconds)} each` : ""
	}`
	const isChartReady =
		AsyncResult.isSuccess(queries.themeColors) && AsyncResult.isSuccess(queries.chartRuntime)
	const isChecksLoading = AsyncResult.isInitial(queries.checks)
	return h.div.class("space-y-3").children(
		HStack(h, { align: "end", justify: "between", wrap: true, className: "gap-x-4 gap-y-2" }).children(
			h.div
				.class("space-y-1")
				.children(
					Eyebrow(h, { as: "h2", className: "mb-0 block" }, [
						`${signalLabels[rule.signalType]}: ${rangeLabel}`,
					]),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						SIGNAL_SOURCE_DESCRIPTION.get(model.signalSource) ?? "",
					),
				),
			SegmentedSelect(h, {
				options: [
					{
						value: "preview" as const,
						label: SIGNAL_SOURCE_LABEL.preview,
						isDisabled: !isPreviewAvailable,
					},
					{
						value: "checks" as const,
						label: SIGNAL_SOURCE_LABEL.checks,
						isDisabled: !isChecksAvailable,
					},
				],
				value: model.signalSource,
				onChange: (source) => Msg.ClickedSignalSource({ source }),
				size: "sm",
				ariaLabel: "Chart data source",
			}),
		),
		RuleChart(h, {
			chartId: "alert-rule-chart",
			model: model.chart,
			onMessage: (message) => Msg.GotChartMessage({ message }),
			colors: AsyncResult.isSuccess(queries.themeColors) ? queries.themeColors.value : {},
			timeZone: h.props.context.timeZone,
			preview: preview.preview,
			checks: chartChecks,
			incidents: state.incidents,
			threshold: rule.threshold,
			thresholdUpper: rule.thresholdUpper,
			criticalThreshold: rule.thresholds[1]?.value ?? null,
			comparator: rule.comparator,
			signalType: rule.signalType,
			window: timelineRangeOf(state.window),
			source: model.signalSource,
			railCoverage,
			selectedBucket: model.selectedBucket?.index ?? null,
			onSelectBucket: (index) => Msg.ClickedRailBucket({ index }),
			isLoading:
				preview.isLoading || !isChartReady || (rule.signalType === "raw_query" && isChecksLoading),
			error: preview.error,
		}),
	)
}

const InvestigationCard = (h: ViewH, state: PageState) => {
	if (state.incidentRows === null) return Skeleton(h, { className: "h-40 w-full" })
	const incident =
		Option.getOrElse(
			Arr.findFirst(state.incidents, (i) => i.status === "open"),
			() => state.incidents[0],
		) ?? null
	if (incident === null) return null
	return Panel(h, { className: "flex-row items-center justify-between gap-4 px-4 py-3" }).children(
		h.div
			.class("min-w-0")
			.children(
				Eyebrow(h, { variant: "label", as: "p" }, ["Investigation"]),
				Typography(h, { size: "sm", truncate: true, as: "p" }).children(
					"Review the latest incident in a durable evidence workspace.",
				),
			),
		Button(h, { size: "sm" }, [Icon(h, "ChatBubbleSparkleIcon"), "Open investigation"]).on(
			"click",
			Msg.ClickedOpenInvestigation({ incidentId: incident.id }),
		),
	)
}

const ChecksSection = (h: ViewH, model: RuleModel, state: PageState, rule: AlertRuleDocument) => {
	const checks = h.queries.checks
	if (AsyncResult.isFailure(checks))
		return h.div.class("space-y-4").children(
			SectionHeading(h, { title: "Checks" }),
			ErrorState(h, {
				failure: Option.getOrElse(Cause.findErrorOption(checks.cause), () =>
					toLoadFailure(new globalThis.Error("The checks could not be read.")),
				),
				title: "Couldn't load checks",
				onRetry: Msg.ClickedReload(),
			}),
		)
	// An anomaly rule's checks only record a severity code: its incidents say more.
	if (rule.signalType === "anomaly") return null
	return ChecksPanel(h, model, {
		rule,
		page: state.page,
		isLoading: AsyncResult.isInitial(checks),
		timeZone: h.props.context.timeZone,
	})
}

export const OverviewTab = (h: ViewH, model: RuleModel, state: PageState, rule: AlertRuleDocument) => {
	const timeZone = h.props.context.timeZone
	const isAnomaly = rule.signalType === "anomaly"
	const checks = state.page?.checks ?? []
	const routingFlows = routingFlowsOfRead(h.props.context.hasAlertFlows, h.queries.flows)
	return h.div.class("space-y-6").children(
		DiagnosisPanel(h, model, {
			rule,
			states: Arr.filter(state.states ?? [], (row) => row.rule_id === rule.id),
			checks,
			openIncidents: Arr.filter(state.incidents, (i) => i.status === "open"),
			destinations: state.destinations,
			deliveryEvents: state.deliveries,
			now: model.nowMs,
			timeZone,
		}),
		...(isAnomaly
			? [
					AnomalyIncidentsSection(h, {
						incidents: state.incidents,
						range: timelineRangeOf(state.window),
						rangeLabel: rangeLabelOf(h.props.search),
						now: model.nowMs,
						timeZone,
					}),
				]
			: [QueryTimeCard(h, rule, checks, timeZone), SignalSection(h, model, state, rule)]),
		InvestigationCard(h, state),
		isAnomaly
			? AnomalyConfiguration(h, rule, state.destinations)
			: Configuration(h, rule, routingFlowOf(routingFlows, rule.id)),
		isRoutingUnknown(routingFlows) ? RoutingUnknownLine(h, Msg.ClickedRetryRoutingFlows()) : null,
		ChecksSection(h, model, state, rule),
	)
}
