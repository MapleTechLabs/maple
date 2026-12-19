/** The workloads list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"

import { RefreshInfra } from "../../../queries/infra"
import { ListInfraWorkloads, ListWorkloadFacets, RetryInfraWorkloads } from "../../../queries/kubernetes"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey } from "../hosts-list/fixtures"
import { type WorkloadsAnswers } from "./fixture-data"

/** The reads on `answers`. */
export const workloadsData = (answers: WorkloadsAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ListInfraWorkloads.toLayer(() => answerEffect(answers.workloads)),
		ListWorkloadFacets.toLayer(() => answerEffect(answers.facets)),
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryInfraWorkloads.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const workloadsIslandLayers = (answers: WorkloadsAnswers) =>
	[workloadsData(answers), ...appRequestsLayer] as const
