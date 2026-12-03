// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Supabase list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { SupabaseStatus } from "../../../queries/integrations"
import {
	ListSupabaseLogIssues,
	ListSupabaseProjects,
	ReadSupabaseFleetInsights,
	RefreshSupabase,
	RefreshSupabaseStatus,
	RetrySupabaseInsights,
	RetrySupabaseIssues,
} from "../../../queries/supabase"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { NOW, type SupabaseAnswers, type SupabaseSearch } from "./fixture-data"

const supabaseData = (answers: SupabaseAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		SupabaseStatus.toLayer(() => answerEffect(answers.status)),
		ListSupabaseProjects.toLayer(() => answerEffect(answers.projects)),
		ListSupabaseLogIssues.toLayer(() => answerEffect(answers.issues)),
		ReadSupabaseFleetInsights.toLayer(() =>
			answers.insights === undefined ? Effect.never : Effect.succeed(answers.insights),
		),
		RefreshSupabase.toLayer(() => Effect.void),
		RefreshSupabaseStatus.toLayer(() => Effect.void),
		RetrySupabaseIssues.toLayer(() => Effect.void),
		RetrySupabaseInsights.toLayer(() => Effect.void),
	)

/** Every service the Supabase list needs, app requests dropped. */
export const supabaseFixtureLayer = (answers: SupabaseAnswers) =>
	Layer.mergeAll(supabaseData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const supabaseIslandLayers = (answers: SupabaseAnswers) =>
	[supabaseData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const supabaseFixtureProps = (orgId: string, search: SupabaseSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
