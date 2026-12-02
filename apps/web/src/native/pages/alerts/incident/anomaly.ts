// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** An anomaly rule's incident: the detector's evidence in place of the rule's chart. */
import type { AnomalyIncidentId } from "@maple/domain/http"
import type { V2AnomalyIncident, V2AnomalyIncidentTimeseries } from "@maple/domain/http/v2"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { deviation, formatSignalValue, SIGNAL_LABEL } from "@maple/web-data/anomalies/format"
import type * as Chart from "@maple/views/charts/chart"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { META_CHIP_CLASS, TRIAGE_STATUS_CHIP } from "@maple/views/lib/anomaly-display"
import { LinkButton } from "@maple/views/kit/Button"
import type { ChartRuntime, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { anomalyIncidentFromV2 } from "../../../../data/anomaly-incidents"
import { AppRoute, hrefOf } from "../../../../route"
import { AnomalyFingerprintRow, AnomalySignalChart, AnomalySummary } from "../../../kit/AnomalyEvidence"

export type AnomalyEvidenceInputs<M> = Readonly<{
	anomalyIncidentId: AnomalyIncidentId
	anomaly: AsyncResult.AsyncResult<V2AnomalyIncident, LoadFailure>
	timeseries: AsyncResult.AsyncResult<V2AnomalyIncidentTimeseries, LoadFailure>
	chart: Chart.Model
	onChartMessage: (message: Chart.Message) => M
	chartRuntime: ChartRuntime
	colors: ThemeColors | null
	now: number
	timeZone: string
}>

const OpenAnomalyLink = <M>(h: Html.H<M>, id: AnomalyIncidentId) =>
	LinkButton(h, { size: "sm", variant: "outline", href: hrefOf(AppRoute.Anomaly({ incidentId: id })) }, [
		"Open anomaly",
		Icon(h, "ArrowRightIcon"),
	])

const Loaded = <M>(h: Html.H<M>, inputs: AnomalyEvidenceInputs<M>, wire: V2AnomalyIncident) => {
	const anomaly = anomalyIncidentFromV2(wire)
	const fmt = (value: number) => formatSignalValue(anomaly.signalType, value)
	const triage = TRIAGE_STATUS_CHIP[anomaly.triageStatus]
	return h.div.class("space-y-4").children(
		AnomalySummary(h, anomaly, inputs.now, inputs.timeZone),
		AnomalySignalChart(h, {
			chartId: "alert-incident-anomaly",
			model: inputs.chart,
			onMessage: inputs.onChartMessage,
			timeseries: inputs.timeseries,
			incident: anomaly,
			colors: inputs.colors,
			chartRuntime: inputs.chartRuntime,
			timeZone: inputs.timeZone,
		}),
		KeyValueList(h, { layout: "split", className: "max-w-md" }).children(
			KeyValue(h, { label: "Signal" }, [SIGNAL_LABEL[anomaly.signalType]]),
			KeyValue(h, { label: "Service", title: anomaly.serviceName }, [
				anomaly.serviceName || EMPTY_VALUE,
			]),
			KeyValue(h, { label: "Environment" }, [anomaly.deploymentEnv || EMPTY_VALUE]),
			KeyValue(h, { label: "Observed", mono: true }, [fmt(anomaly.lastObservedValue)]),
			KeyValue(h, { label: "Baseline", mono: true }, [fmt(anomaly.baselineMedian)]),
			KeyValue(h, { label: "Deviation", mono: true }, [deviation(anomaly).label]),
		),
		anomaly.fingerprints.length > 0 &&
			h.div
				.class("space-y-1")
				.children(
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						`Grouped errors · ${anomaly.fingerprints.length}`,
					),
					h.div
						.class("max-w-md")
						.children(
							Arr.map(anomaly.fingerprints, (fingerprint) =>
								AnomalyFingerprintRow(h, anomaly, fingerprint),
							),
						),
				),
		HStack(h, { gap: "2", wrap: true }).children(
			OpenAnomalyLink(h, inputs.anomalyIncidentId),
			anomaly.errorIssueId !== null &&
				LinkButton(
					h,
					{
						size: "sm",
						variant: "outline",
						href: hrefOf(AppRoute.ErrorIssue({ issueId: anomaly.errorIssueId, search: {} })),
					},
					["Open issue", Icon(h, "ArrowRightIcon")],
				),
			triage === null
				? Typography(h, { size: "xs", tone: "muted" }).children("No AI triage yet")
				: Badge(h, {
						pill: true,
						size: "sm",
						variant: triage.variant,
						className: META_CHIP_CLASS,
					}).children(triage.label),
		),
	)
}

const Failed = <M>(h: Html.H<M>, id: AnomalyIncidentId) =>
	h.div
		.class("space-y-3")
		.children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"Couldn't load the anomaly behind this incident",
			),
			OpenAnomalyLink(h, id),
		)

/** The anomaly evidence section, under its "Anomaly · group" heading. */
export const AnomalyEvidenceSection = <M>(h: Html.H<M>, heading: string, inputs: AnomalyEvidenceInputs<M>) =>
	h.section.class("space-y-3").children(
		Eyebrow(h, { as: "h2" }, [heading]),
		AsyncResult.matchWithError(inputs.anomaly, {
			onInitial: () => Skeleton(h, { className: "h-[300px] w-full" }),
			onError: () => Failed(h, inputs.anomalyIncidentId),
			onDefect: () => Failed(h, inputs.anomalyIncidentId),
			onSuccess: (result) => Loaded(h, inputs, result.value),
		}),
	)
