// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The pods list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import {
	ListInfraPods,
	ListPodFacets,
	ReadPodRestarts,
	ReadPodSeries,
	ReadPodsSummary,
	ReadPodSummary,
	RetryInfraPods,
	RetryPodSummary,
} from "../../../queries/kubernetes"
import { fixtureChartEnv } from "../container-detail/fixtures"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import type { PodsAnswers, PodsSearch } from "./fixture-data"

/** The reads on `answers`. */
export const podsData = (answers: PodsAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ListInfraPods.toLayer(() => answerEffect(answers.pods)),
		ReadPodRestarts.toLayer(() => answerEffect(answers.restarts)),
		ReadPodsSummary.toLayer(() => answerEffect(answers.summary)),
		ListPodFacets.toLayer(() => answerEffect(answers.facets)),
		ReadPodSummary.toLayer(() => answerEffect(answers.peekSummary)),
		ReadPodSeries.toLayer(() => answerEffect(answers.peekSeries)),
		fixtureChartEnv,
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryInfraPods.toLayer(() => Effect.void),
		RetryPodSummary.toLayer(() => Effect.void),
	)

/** Every service the pods list needs, app requests dropped. */
export const podsFixtureLayer = (answers: PodsAnswers) => Layer.mergeAll(podsData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const podsIslandLayers = (answers: PodsAnswers) => [podsData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const podsFixtureProps = (orgId: string, search: PodsSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
