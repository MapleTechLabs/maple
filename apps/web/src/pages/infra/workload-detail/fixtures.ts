// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workload detail on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import {
	ListInfraPods,
	ReadWorkloadSeries,
	ReadWorkloadSummary,
	RetryInfraPods,
	RetryWorkloadSummary,
} from "../../../queries/kubernetes"
import { fixtureChartEnv } from "../container-detail/fixtures"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey } from "../hosts-list/fixtures"
import { WORKLOAD_NAME, type WorkloadDetailAnswers, type WorkloadMetric } from "./fixture-data"
import { seriesOf } from "../kit/k8s-fixture-data"

const workloadSeriesFor = (metric: WorkloadMetric, groupByPod: boolean) => {
	const pods = ["checkout-api-7f9c-a1", "checkout-api-7f9c-b2", "checkout-api-7f9c-c3"] as const
	switch (metric) {
		case "cpu_limit":
			if (!groupByPod)
				return seriesOf(WORKLOAD_NAME, "percent", { base: 0.54, amp: 0.14, phase: 0.2, spike: 0.28 })
			return {
				unit: "percent",
				rows: [
					...seriesOf(pods[0], "percent", { base: 0.64, amp: 0.14, phase: 0.2, spike: 0.28 }).rows,
					...seriesOf(pods[1], "percent", { base: 0.48, amp: 0.12, phase: 1.1, spike: 0.22 }).rows,
					...seriesOf(pods[2], "percent", { base: 0.36, amp: 0.1, phase: 2.0, spike: 0.14 }).rows,
				],
			}
		case "memory_limit":
			if (!groupByPod)
				return seriesOf(WORKLOAD_NAME, "percent", { base: 0.42, amp: 0.04, phase: 1.4, spike: 0.06 })
			return {
				unit: "percent",
				rows: [
					...seriesOf(pods[0], "percent", { base: 0.52, amp: 0.04, phase: 0.4, spike: 0.07 }).rows,
					...seriesOf(pods[1], "percent", { base: 0.41, amp: 0.03, phase: 1.5, spike: 0.05 }).rows,
					...seriesOf(pods[2], "percent", { base: 0.33, amp: 0.03, phase: 2.3, spike: 0.04 }).rows,
				],
			}
		case "cpu_usage":
			if (!groupByPod)
				return seriesOf(WORKLOAD_NAME, "cores", { base: 1.12, amp: 0.28, phase: 0.2, spike: 0.52 })
			return {
				unit: "cores",
				rows: [
					...seriesOf(pods[0], "cores", { base: 0.48, amp: 0.12, phase: 0.2, spike: 0.24 }).rows,
					...seriesOf(pods[1], "cores", { base: 0.37, amp: 0.09, phase: 1.1, spike: 0.18 }).rows,
					...seriesOf(pods[2], "cores", { base: 0.27, amp: 0.07, phase: 2.0, spike: 0.12 }).rows,
				],
			}
	}
}

const detailData = (answers: WorkloadDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadWorkloadSummary.toLayer(() => answerEffect(answers.summary)),
		ListInfraPods.toLayer(() => answerEffect(answers.pods)),
		ReadWorkloadSeries.toLayer(({ metric, groupByPod }) =>
			answers.series !== undefined && "ok" in answers.series && answers.series.ok.rows.length > 0
				? Effect.succeed(workloadSeriesFor(metric, groupByPod === true))
				: answerEffect(answers.series),
		),
		fixtureChartEnv,
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryWorkloadSummary.toLayer(() => Effect.void),
		RetryInfraPods.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const workloadDetailIslandLayers = (answers: WorkloadDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture workload, in UTC, on a desktop viewport. */
export const workloadDetailFixtureProps = (orgId: string, answers: WorkloadDetailAnswers) => ({
	kind: answers.kind ?? "deployment",
	workloadName: WORKLOAD_NAME,
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
