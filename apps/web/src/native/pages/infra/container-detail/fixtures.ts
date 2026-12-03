// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The container detail on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadContainerSeries,
	ReadContainerSummary,
	RefreshInfra,
	RetryContainerSummary,
} from "../../../queries/infra"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import { CONTAINER_NAME, type ContainerDetailAnswers, type ContainerDetailSearch } from "./fixture-data"

/** The chart library and theme answered at once. */
export const fixtureChartEnv = Layer.mergeAll(
	LoadChartRuntime.toLayer(() => Effect.succeed({})),
	ReadThemeColors.toLayer(() => Stream.make({})),
)

const detailData = (answers: ContainerDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadContainerSummary.toLayer(() => answerEffect(answers.summary)),
		ReadContainerSeries.toLayer(() => answerEffect(answers.series)),
		fixtureChartEnv,
		RefreshInfra.toLayer(() => Effect.void),
		RetryContainerSummary.toLayer(() => Effect.void),
	)

/** Every service the container detail needs, app requests dropped. */
export const containerDetailFixtureLayer = (answers: ContainerDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const containerDetailIslandLayers = (answers: ContainerDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture container on `search`, in UTC, on a desktop viewport. */
export const containerDetailFixtureProps = (orgId: string, search: ContainerDetailSearch) => ({
	containerName: CONTAINER_NAME,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
