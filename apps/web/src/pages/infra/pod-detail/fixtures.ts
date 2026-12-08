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
import { fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import { POD_NAME, type PodDetailAnswers, type PodDetailSearch } from "./fixture-data"

const detailData = (answers: PodDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadPodSummary.toLayer(() => answerEffect(answers.summary)),
		ReadPodRestarts.toLayer(() => answerEffect(answers.restarts)),
		ReadPodSeries.toLayer(() => answerEffect(answers.series)),
		fixtureChartEnv,
		RefreshInfra.toLayer(() => Effect.void),
		RetryPodSummary.toLayer(() => Effect.void),
	)

/** Every service the pod detail needs, app requests dropped. */
export const podDetailFixtureLayer = (answers: PodDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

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
