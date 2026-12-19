/** The Railway list on fixture data, for its tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"

import { RailwayStatus } from "../../../queries/integrations"
import { ListRailwayServices, RefreshRailway, RefreshRailwayStatus } from "../../../queries/railway"
import { fixtureInfraWindow } from "../../infra/hosts-list/fixtures"
import { NOW, type RailwayAnswers } from "./fixture-data"

type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure } | undefined

export const answerEffect = <A>(answer: Answer<A>): Effect.Effect<A, LoadFailure> =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const railwayData = (answers: RailwayAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(NOW),
		RailwayStatus.toLayer(() => answerEffect(answers.status)),
		ListRailwayServices.toLayer(() => answerEffect(answers.services)),
		RefreshRailway.toLayer(() => Effect.void),
		RefreshRailwayStatus.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const railwayIslandLayers = (answers: RailwayAnswers) =>
	[railwayData(answers), ...appRequestsLayer] as const
