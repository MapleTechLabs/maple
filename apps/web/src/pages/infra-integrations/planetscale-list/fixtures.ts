// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The PlanetScale list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import { ListPlanetscaleStats, RefreshPlanetscaleStats } from "../../../queries/planetscale"
import { fixtureInfraWindow, silentRequests } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { NOW, type PlanetscaleAnswers, type PlanetscaleSearch } from "./fixture-data"

const planetscaleData = (answers: PlanetscaleAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		PlanetscaleStatus.toLayer(() => answerEffect(answers.status)),
		PlanetscaleDatabases.toLayer(() => answerEffect(answers.databases)),
		ListPlanetscaleStats.toLayer(() => answerEffect(answers.stats)),
		RefreshPlanetscaleStats.toLayer(() => Effect.void),
	)

/** Every service the PlanetScale list needs, app requests dropped. */
export const planetscaleFixtureLayer = (answers: PlanetscaleAnswers) =>
	Layer.mergeAll(planetscaleData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const planetscaleIslandLayers = (answers: PlanetscaleAnswers) =>
	[planetscaleData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const planetscaleFixtureProps = (orgId: string, search: PlanetscaleSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
