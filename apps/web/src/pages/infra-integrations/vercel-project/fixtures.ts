// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel project page on fixture data, for its tests and lab entries: no API, no writes. */
import { DateTime, Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { VercelStatus } from "../../../queries/integrations"
import {
	ListVercelProjects,
	ReadVercelAiGateway,
	ReadVercelBreakdown,
	ReadVercelDependencies,
	ReadVercelDeployments,
	ReadVercelFunctionSeries,
	ReadVercelFunctions,
	ReadVercelLatencySeries,
	ReadVercelProjectDetail,
	ReadVercelRequestSeries,
	ReadVercelSpeedInsights,
	ReadVercelWebAnalytics,
} from "../../../queries/vercel"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../aws-list/fixtures"
import { vercelRefreshes } from "../vercel-list/fixtures"
import { NOW, PROJECT_ID, type ProjectAnswers } from "./fixture-data"

const chartEnv = (answers: ProjectAnswers, isLab: boolean) =>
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

const projectData = (answers: ProjectAnswers, isLab: boolean) =>
	Layer.mergeAll(
		// The lab's fixtures are relative to the clock they were loaded under: its window is now.
		fixtureInfraWindow(isLab ? DateTime.nowUnsafe().epochMilliseconds : NOW),
		VercelStatus.toLayer(() => answerEffect(answers.status)),
		ListVercelProjects.toLayer(() => answerEffect(answers.projects)),
		ReadVercelRequestSeries.toLayer(() => answerEffect(answers.buckets)),
		ReadVercelLatencySeries.toLayer(() => answerEffect(answers.latency)),
		ReadVercelBreakdown.toLayer(() => answerEffect(answers.breakdown)),
		ReadVercelProjectDetail.toLayer(() => answerEffect(answers.detail)),
		ReadVercelDeployments.toLayer(() => answerEffect(answers.deployments)),
		ReadVercelAiGateway.toLayer(() => answerEffect(answers.aiGateway)),
		ReadVercelFunctions.toLayer(() => answerEffect(answers.functions)),
		ReadVercelFunctionSeries.toLayer(() => answerEffect(answers.functionSeries)),
		ReadVercelDependencies.toLayer(() => answerEffect(answers.dependencies)),
		ReadVercelSpeedInsights.toLayer(() => answerEffect(answers.speedInsights)),
		ReadVercelWebAnalytics.toLayer(() => answerEffect(answers.webAnalytics)),
		chartEnv(answers, isLab),
		vercelRefreshes,
	)

/** Every service the project page needs, app requests dropped. */
export const vercelProjectFixtureLayer = (answers: ProjectAnswers) =>
	Layer.mergeAll(projectData(answers, false), silentRequests)

/** The reads with the real chart env and app requests, for the shell lab's island. */
export const vercelProjectIslandLayers = (answers: ProjectAnswers) =>
	[projectData(answers, true), ...appRequestsLayer] as const

/** The page's props for the answers' project and search, in UTC, on a desktop viewport. */
export const vercelProjectFixtureProps = (orgId: string, answers: ProjectAnswers) => ({
	projectId: answers.projectId ?? PROJECT_ID,
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
