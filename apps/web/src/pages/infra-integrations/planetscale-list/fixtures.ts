/** The PlanetScale list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"

import { PlanetscaleDatabases, PlanetscaleStatus } from "../../../queries/integrations"
import {
	ListPlanetscaleStats,
	RefreshPlanetscaleStats,
	RefreshPlanetscaleStatus,
} from "../../../queries/planetscale"
import { fixtureInfraWindow } from "../../infra/hosts-list/fixtures"
import { answerEffect } from "../railway-list/fixtures"
import { NOW, type PlanetscaleAnswers } from "./fixture-data"

const planetscaleData = (answers: PlanetscaleAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		PlanetscaleStatus.toLayer(() => answerEffect(answers.status)),
		PlanetscaleDatabases.toLayer(() => answerEffect(answers.databases)),
		ListPlanetscaleStats.toLayer(() => answerEffect(answers.stats)),
		RefreshPlanetscaleStats.toLayer(() => Effect.void),
		RefreshPlanetscaleStatus.layer,
	)

/** The reads with the real app requests, for the shell lab's island. */
export const planetscaleIslandLayers = (answers: PlanetscaleAnswers) =>
	[planetscaleData(answers), ...appRequestsLayer] as const
