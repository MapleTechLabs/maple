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
import { fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import { WORKLOAD_NAME, type WorkloadDetailAnswers } from "./fixture-data"

const detailData = (answers: WorkloadDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadWorkloadSummary.toLayer(() => answerEffect(answers.summary)),
		ListInfraPods.toLayer(() => answerEffect(answers.pods)),
		ReadWorkloadSeries.toLayer(() => answerEffect(answers.series)),
		fixtureChartEnv,
		RefreshInfra.toLayer(() => Effect.void),
		RetryWorkloadSummary.toLayer(() => Effect.void),
		RetryInfraPods.toLayer(() => Effect.void),
	)

/** Every service the workload detail needs, app requests dropped. */
export const workloadDetailFixtureLayer = (answers: WorkloadDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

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
