// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The containers list on fixture data, for its tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import {
	ListContainerFacets,
	ListInfraContainers,
	ReadContainersSummary,
	RefreshInfra,
	RetryInfraContainers,
} from "../../../queries/infra"
import { fixtureInfraWindow, fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import type { ContainersAnswers, ContainersSearch } from "./fixture-data"

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

/** `undefined` never answers: the read stays loading. */
export const answerEffect = <A>(answer: Answer<A>): Effect.Effect<A, LoadFailure> =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const containersData = (answers: ContainersAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ListInfraContainers.toLayer(() => answerEffect(answers.containers)),
		ReadContainersSummary.toLayer(() => answerEffect(answers.summary)),
		ListContainerFacets.toLayer(() => answerEffect(answers.facets)),
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryInfraContainers.toLayer(() => Effect.void),
	)

/** Every service the containers list needs, app requests dropped. */
export const containersFixtureLayer = (answers: ContainersAnswers) =>
	Layer.mergeAll(containersData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const containersIslandLayers = (answers: ContainersAnswers) =>
	[containersData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const containersFixtureProps = (orgId: string, search: ContainersSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
