// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The infra overview on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer, ReadInfraSurfaces } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { ReadInfraPresence, ReadInfraSource, RetryInfraOverview } from "../../../queries/infra-overview"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureIngestKey, fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import { type OverviewAnswers, settledInfra } from "./fixture-data"

const overviewData = (answers: OverviewAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadInfraPresence.toLayer(() => answerEffect(answers.presence)),
		ReadInfraSource.toLayer(({ source }) => answerEffect(answers.sources?.[source])),
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryInfraOverview.toLayer(() => Effect.void),
	)

/** Every service the overview needs, app requests dropped. */
export const overviewFixtureLayer = (answers: OverviewAnswers) =>
	Layer.mergeAll(
		overviewData(answers),
		silentRequests,
		ReadInfraSurfaces.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const overviewIslandLayers = (answers: OverviewAnswers) =>
	[overviewData(answers), ...appRequestsLayer] as const

/** The page's props over the shell's settled statuses, in UTC, on a desktop viewport. */
export const overviewFixtureProps = (orgId: string, answers: OverviewAnswers) => ({
	search: answers.search ?? {},
	context: {
		...fixtureNativeContext({ orgId, timeZone: "UTC" }),
		infra: { ...settledInfra(answers.integrations), remembered: null },
	},
	media: DESKTOP_MEDIA,
})
