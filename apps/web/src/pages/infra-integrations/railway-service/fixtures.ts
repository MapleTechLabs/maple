/** The Railway service page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"

import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ListRailwayServices,
	ListTracedServices,
	ReadRailwaySeries,
	RefreshRailway,
} from "../../../queries/railway"
import { fixtureInfraWindow } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { NOW, type ServiceAnswers } from "./fixture-data"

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

/** The reads with the real app requests, for the shell lab's island. */
export const serviceIslandLayers = (answers: ServiceAnswers) =>
	[serviceData(answers), ...appRequestsLayer] as const
