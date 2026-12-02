// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Railway service page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ListRailwayServices,
	ListTracedServices,
	ReadRailwaySeries,
	RefreshRailway,
} from "../../../queries/railway"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { NOW, SERVICE_ID, type ServiceAnswers, type ServiceSearch } from "./fixture-data"

const chartEnv = (answers: ServiceAnswers) =>
	answers.chartEnv === true
		? Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.succeed({})),
				ReadThemeColors.toLayer(() => Stream.make({})),
			)
		: Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.never),
				ReadThemeColors.toLayer(() => Stream.never),
			)

const serviceData = (answers: ServiceAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		ListRailwayServices.toLayer(() => answerEffect(answers.services)),
		ReadRailwaySeries.toLayer(() => answerEffect(answers.series)),
		ListTracedServices.toLayer(() => answerEffect(answers.traced)),
		RefreshRailway.toLayer(() => Effect.void),
		chartEnv(answers),
	)

/** Every service the page needs, app requests dropped. */
export const serviceFixtureLayer = (answers: ServiceAnswers) =>
	Layer.mergeAll(serviceData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const serviceIslandLayers = (answers: ServiceAnswers) =>
	[serviceData(answers), ...appRequestsLayer] as const

/** The page's props for the fixture service on `search`, in UTC, on a desktop viewport. */
export const serviceFixtureProps = (orgId: string, search: ServiceSearch) => ({
	serviceId: SERVICE_ID,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
