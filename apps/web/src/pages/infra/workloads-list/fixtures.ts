// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workloads list on fixture data, for its tests and lab entries: no API, no writes. */
import { Effect, Layer } from "effect"
import { appRequestsLayer, ReadInfraSurfaces } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { ListInfraWorkloads, ListWorkloadFacets, RetryInfraWorkloads } from "../../../queries/kubernetes"
import { answerEffect } from "../containers-list/fixtures"
import { fixtureInfraWindow, fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import { infraSurfacesOf, type WorkloadsAnswers } from "./fixture-data"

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

/** Every service the workloads list needs, app requests dropped. */
export const workloadsFixtureLayer = (answers: WorkloadsAnswers) =>
	Layer.mergeAll(
		workloadsData(answers),
		silentRequests,
		ReadInfraSurfaces.toLayer(() => Effect.void),
	)

/** The reads with the real app requests, for the shell lab's island. */
export const workloadsIslandLayers = (answers: WorkloadsAnswers) =>
	[workloadsData(answers), ...appRequestsLayer] as const

/** The page's props for `answers`, in UTC, on a desktop viewport, with its presence probe. */
export const workloadsFixtureProps = (orgId: string, answers: WorkloadsAnswers) => ({
	search: answers.search ?? {},
	context: {
		...fixtureNativeContext({ orgId, timeZone: "UTC" }),
		infra:
			answers.presence === undefined
				? null
				: { ...infraSurfacesOf(answers.presence), remembered: null },
	},
	media: DESKTOP_MEDIA,
})
