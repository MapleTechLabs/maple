// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel list on fixture data, for its tests and lab entries: no API, no writes. */
import { DateTime, Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { VercelStatus } from "../../../queries/integrations"
import {
	ListVercelProjects,
	ReadVercelAiGateway,
	ReadVercelDeployments,
	ReadVercelLatencySeries,
	ReadVercelRequestSeries,
	ReadVercelSpeedInsights,
	ReadVercelWebAnalytics,
	RefreshVercel,
	RefreshVercelStatus,
	RetryVercel,
} from "../../../queries/vercel"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { NOW, type VercelAnswers } from "./fixture-data"

/** The writes that only invalidate, answered at once. */
export const vercelRefreshes = Layer.mergeAll(
	RefreshVercel.toLayer(() => Effect.void),
	RefreshVercelStatus.toLayer(() => Effect.void),
	RetryVercel.toLayer(() => Effect.void),
)

const chartEnv = (answers: VercelAnswers, isLab: boolean) =>
	answers.chartEnv !== true
		? Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.never),
				ReadThemeColors.toLayer(() => Stream.never),
			)
		: isLab
			? Layer.mergeAll(LoadChartRuntime.layer, ReadThemeColors.layer)
			: Layer.mergeAll(
					LoadChartRuntime.toLayer(() => Effect.succeed({})),
					ReadThemeColors.toLayer(() => Stream.make({})),
				)

const listData = (answers: VercelAnswers, isLab: boolean) =>
	Layer.mergeAll(
		// The lab's fixtures are relative to the clock they were loaded under: its window is now.
		fixtureInfraWindow(isLab ? DateTime.nowUnsafe().epochMilliseconds : NOW),
		VercelStatus.toLayer(() => answerEffect(answers.status)),
		ListVercelProjects.toLayer(() => answerEffect(answers.projects)),
		ReadVercelRequestSeries.toLayer(() => answerEffect(answers.buckets)),
		ReadVercelLatencySeries.toLayer(() => answerEffect(answers.latency)),
		ReadVercelAiGateway.toLayer(() => answerEffect(answers.aiGateway)),
		ReadVercelDeployments.toLayer(() => answerEffect(answers.deployments)),
		ReadVercelSpeedInsights.toLayer(() => answerEffect(answers.speedInsights)),
		ReadVercelWebAnalytics.toLayer(() => answerEffect(answers.webAnalytics)),
		chartEnv(answers, isLab),
		vercelRefreshes,
	)

/** Every service the Vercel list needs, app requests dropped. */
export const vercelListFixtureLayer = (answers: VercelAnswers) =>
	Layer.mergeAll(listData(answers, false), silentRequests)

/** The reads with the real chart env and app requests, for the shell lab's island. */
export const vercelListIslandLayers = (answers: VercelAnswers) =>
	[listData(answers, true), ...appRequestsLayer] as const

/** The page's props for the answers' search, in UTC, on a desktop viewport. */
export const vercelListFixtureProps = (orgId: string, answers: VercelAnswers) => ({
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
