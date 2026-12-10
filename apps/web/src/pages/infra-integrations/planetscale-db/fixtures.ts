// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The PlanetScale database page on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import {
	ListPlanetscaleBranchStats,
	ListPlanetscaleEvents,
	ReadPlanetscaleQueryInsights,
	ReadPlanetscaleTimeseries,
	RefreshPlanetscaleDatabase,
	RetryPlanetscaleBranchStats,
	RetryPlanetscaleTimeseries,
} from "../../../queries/planetscale"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { type DatabaseAnswers, type DatabaseSearch, DB, NOW } from "./fixture-data"

const chartEnv = (answers: DatabaseAnswers) =>
	answers.chartEnv === true
		? Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.succeed({})),
				ReadThemeColors.toLayer(() => Stream.make({})),
			)
		: Layer.mergeAll(
				LoadChartRuntime.toLayer(() => Effect.never),
				ReadThemeColors.toLayer(() => Stream.never),
			)

const databaseData = (answers: DatabaseAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		PlanetscaleStatus.toLayer(() => answerEffect(answers.status)),
		PlanetscaleDatabases.toLayer(() => answerEffect(answers.databases)),
		ListPlanetscaleBranchStats.toLayer(() => answerEffect(answers.branchStats)),
		ReadPlanetscaleTimeseries.toLayer(() => answerEffect(answers.timeseries)),
		ListPlanetscaleEvents.toLayer(() => answerEffect(answers.events)),
		ReadPlanetscaleQueryInsights.toLayer(() => answerEffect(answers.insights)),
		RetryPlanetscaleTimeseries.toLayer(() => Effect.void),
		RetryPlanetscaleBranchStats.toLayer(() => Effect.void),
		RefreshPlanetscaleDatabase.toLayer(() => Effect.void),
		chartEnv(answers),
	)

/** Every service the page needs, app requests dropped. */
export const databaseFixtureLayer = (answers: DatabaseAnswers) =>
	Layer.mergeAll(databaseData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const databaseIslandLayers = (answers: DatabaseAnswers) =>
	[databaseData(answers), ...appRequestsLayer] as const

/** The page's props for the state's database, in UTC, on a desktop viewport. */
export const databaseFixtureProps = (
	orgId: string,
	answers: DatabaseAnswers,
	search: DatabaseSearch = {},
) => ({
	dbName: answers.dbName ?? DB,
	search: answers.search ?? search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
