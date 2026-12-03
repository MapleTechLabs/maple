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
import { fixtureInfraWindow, silentRequests } from "../hosts-list/fixtures"
import { NODE_NAME, type NodeDetailAnswers, type NodeDetailSearch } from "./fixture-data"

const detailData = (answers: NodeDetailAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ReadNodeSummary.toLayer(() => answerEffect(answers.summary)),
		ListInfraPods.toLayer(() => answerEffect(answers.pods)),
		ReadNodeSeries.toLayer(() => answerEffect(answers.series)),
		fixtureChartEnv,
		RefreshInfra.toLayer(() => Effect.void),
	)

/** Every service the node detail needs, app requests dropped. */
export const nodeDetailFixtureLayer = (answers: NodeDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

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
