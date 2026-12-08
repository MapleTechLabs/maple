// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The nodes list on fixture data, for its tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { ListInfraNodes, ListNodeFacets, RetryInfraNodes } from "../../../queries/kubernetes"
import { fixtureInfraWindow, fixtureIngestKey, silentRequests } from "../hosts-list/fixtures"
import type { NodesAnswers, NodesSearch } from "./fixture-data"

const answered = <A>(
	answer: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined,
): Effect.Effect<A, LoadFailure> =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

/** The reads on `answers`. */
export const nodesData = (answers: NodesAnswers) =>
	Layer.mergeAll(
		fixtureInfraWindow(),
		ListInfraNodes.toLayer(() => answered(answers.nodes)),
		ListNodeFacets.toLayer(() => answered(answers.facets)),
		fixtureIngestKey,
		RefreshInfra.toLayer(() => Effect.void),
		RetryInfraNodes.toLayer(() => Effect.void),
	)

/** Every service the nodes list needs, app requests dropped. */
export const nodesFixtureLayer = (answers: NodesAnswers) => Layer.mergeAll(nodesData(answers), silentRequests)

/** The reads with the real app requests, for the shell lab's island. */
export const nodesIslandLayers = (answers: NodesAnswers) => [nodesData(answers), ...appRequestsLayer] as const

/** The page's props on `search`, in UTC, on a desktop viewport. */
export const nodesFixtureProps = (orgId: string, search: NodesSearch) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
