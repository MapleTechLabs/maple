// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The flows list on fixture data, for its tests and lab entries: no API. */
import type { V2AlertFlow } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../../context"
import { ListAlertFlows, RefreshAlertFlows } from "../../../../queries/alert-flows"
import { FlowsListPageNoDeps } from "./FlowsListPage"

/** What the list answers; `null` never answers (the page still loading). */
export type FixtureFlows = Effect.Effect<ReadonlyArray<V2AlertFlow>, LoadFailure> | null

const fixtureData = (flows: FixtureFlows) =>
	Layer.mergeAll(
		ListAlertFlows.toLayer(() => flows ?? Effect.never),
		RefreshAlertFlows.toLayer(() => Effect.void),
	)

export const flowsListFixtureProps = (orgId: string) => ({
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** The page on fixture data with the real app requests, for the shell lab. */
export const flowsListIslandFixturePage = (flows: FixtureFlows) =>
	FlowsListPageNoDeps.pipe(Component.provide([fixtureData(flows), ...appRequestsLayer]))
