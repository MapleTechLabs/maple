// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Supabase project page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { SupabaseStatus } from "../../../queries/integrations"
import { ListSupabaseLogIssues, ListSupabaseProjects } from "../../../queries/supabase"
import {
	ListSupabaseProjectCallers,
	ReadSupabaseApiTopPaths,
	ReadSupabaseApiTraffic,
	ReadSupabaseProjectInsights,
	ReadSupabaseProjectTimeseries,
	RefreshSupabaseProject,
	RetrySupabaseProjectSection,
} from "../../../queries/supabase-project"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { NOW, type ProjectAnswers, type ProjectSearch, REF } from "./fixture-data"

const chartEnv = (answers: ProjectAnswers) =>
	answers.chartEnv === true
		? Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.succeed({})),
				ReadThemeColors.toLayer(() => Stream.make({})),
			)
		: Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.never),
				ReadThemeColors.toLayer(() => Stream.never),
			)

const projectData = (answers: ProjectAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		SupabaseStatus.toLayer(() => answerEffect(answers.status)),
		ListSupabaseProjects.toLayer(() => answerEffect(answers.projects)),
		ListSupabaseLogIssues.toLayer(() => answerEffect(answers.issues)),
		ReadSupabaseProjectTimeseries.toLayer(() => answerEffect(answers.timeseries)),
		ReadSupabaseApiTraffic.toLayer(() => answerEffect(answers.traffic)),
		ReadSupabaseApiTopPaths.toLayer(() => answerEffect(answers.topPaths)),
		ListSupabaseProjectCallers.toLayer(() => answerEffect(answers.callers)),
		ReadSupabaseProjectInsights.toLayer(() => answerEffect(answers.insights)),
		RefreshSupabaseProject.toLayer(() => Effect.void),
		RetrySupabaseProjectSection.toLayer(() => Effect.void),
		chartEnv(answers),
	)

/** Every service the page needs, app requests dropped. */
export const projectFixtureLayer = (answers: ProjectAnswers) =>
	Layer.mergeAll(projectData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const projectIslandLayers = (answers: ProjectAnswers) =>
	[projectData(answers), ...appRequestsLayer] as const

/** The page's props for the state's project on `search`, in UTC, on a desktop viewport. */
export const projectFixtureProps = (orgId: string, answers: ProjectAnswers, search: ProjectSearch = {}) => ({
	projectRef: answers.projectRef ?? REF,
	search: answers.search ?? search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
