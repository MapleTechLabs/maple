// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The host detail on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { ReadHostSeries, ReadHostSummary, RefreshInfra, RetryHostSummary } from "../../../queries/infra"
import { fixtureChartEnv } from "../container-detail/fixtures"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import { HOST_NAME, type HostDetailAnswers, type HostDetailSearch } from "./fixture-data"

const detailData = (answers: HostDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadHostSummary.toLayer(() => answerEffect(answers.summary)),
		ReadHostSeries.toLayer(({ metric }) => answerEffect(answers.series?.[metric])),
		fixtureChartEnv,
		RefreshInfra.toLayer(() => Effect.void),
		RetryHostSummary.toLayer(() => Effect.void),
	)

/** Every service the host detail needs, app requests dropped. */
export const hostDetailFixtureLayer = (answers: HostDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const hostDetailIslandLayers = (answers: HostDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture host on `search`, in UTC, on a desktop viewport. */
export const hostDetailFixtureProps = (orgId: string, search: HostDetailSearch) => ({
	hostName: HOST_NAME,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
