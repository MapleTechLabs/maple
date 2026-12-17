// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The pod detail on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { ReadPodRestarts, ReadPodSeries, ReadPodSummary, RetryPodSummary } from "../../../queries/kubernetes"
import { fixtureChartEnv } from "../container-detail/fixtures"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey } from "../hosts-list/fixtures"
import { POD_NAME, type PodDetailAnswers, type PodDetailSearch, type PodMetric } from "./fixture-data"
import { seriesOf } from "../kit/k8s-fixture-data"

const podSeriesFor = (metric: PodMetric) => {
	switch (metric) {
		case "cpu_limit":
			return seriesOf("", "percent", { base: 0.56, amp: 0.14, phase: 0.2, spike: 0.32 })
		case "memory_limit":
			return seriesOf("", "percent", { base: 0.44, amp: 0.05, phase: 1.1, spike: 0.08 })
		case "cpu_usage":
			return seriesOf("", "cores", { base: 0.24, amp: 0.08, phase: 0.2, spike: 0.16 })
		case "cpu_request":
			return seriesOf("", "percent", { base: 0.72, amp: 0.18, phase: 0.2, spike: 0.42 })
		case "memory_request":
			return seriesOf("", "percent", { base: 0.58, amp: 0.06, phase: 1.1, spike: 0.1 })
	}
}

const detailData = (answers: PodDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadPodSummary.toLayer(() => answerEffect(answers.summary)),
		ReadPodRestarts.toLayer(() => answerEffect(answers.restarts)),
		ReadPodSeries.toLayer(({ metric }) =>
			answers.series !== undefined && "ok" in answers.series && answers.series.ok.rows.length > 0
				? Effect.succeed(podSeriesFor(metric))
				: answerEffect(answers.series),
		),
		fixtureChartEnv,
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryPodSummary.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const podDetailIslandLayers = (answers: PodDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture pod on `search`, in UTC, on a desktop viewport. */
export const podDetailFixtureProps = (orgId: string, search: PodDetailSearch) => ({
	podName: POD_NAME,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
