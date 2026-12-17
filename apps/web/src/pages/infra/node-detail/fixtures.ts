// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The node detail on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { ListInfraPods, ReadNodeSeries, ReadNodeSummary } from "../../../queries/kubernetes"
import { fixtureChartEnv } from "../container-detail/fixtures"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey } from "../hosts-list/fixtures"
import { NODE_NAME, type NodeDetailAnswers, type NodeDetailSearch, type NodeMetric } from "./fixture-data"
import { seriesOf } from "../kit/k8s-fixture-data"

const nodeSeriesFor = (metric: NodeMetric) => {
	switch (metric) {
		case "cpu_utilization":
			return seriesOf("", "percent", { base: 0.62, amp: 0.13, phase: 0.3, spike: 0.24 })
		case "memory_utilization":
			return seriesOf("", "percent", { base: 0.36, amp: 0.04, phase: 1.4, spike: 0.06 })
		case "cpu_usage":
			return seriesOf("", "cores", { base: 2.48, amp: 0.52, phase: 0.3, spike: 0.96 })
		case "memory_usage":
			return seriesOf("", "bytes", { base: 5.8e9, amp: 0.6e9, phase: 1.4, spike: 0.9e9 })
		case "uptime":
			return seriesOf("", "seconds", { base: 950_400, amp: 0, phase: 0, spike: 3_600 })
	}
}

const detailData = (answers: NodeDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadNodeSummary.toLayer(() => answerEffect(answers.summary)),
		ListInfraPods.toLayer(() => answerEffect(answers.pods)),
		ReadNodeSeries.toLayer(({ metric }) =>
			answers.series !== undefined && "ok" in answers.series && answers.series.ok.rows.length > 0
				? Effect.succeed(nodeSeriesFor(metric))
				: answerEffect(answers.series),
		),
		fixtureChartEnv,
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const nodeDetailIslandLayers = (answers: NodeDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture node on `search`, in UTC, on a desktop viewport. */
export const nodeDetailFixtureProps = (orgId: string, search: NodeDetailSearch) => ({
	nodeName: NODE_NAME,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
