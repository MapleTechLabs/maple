// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The run page on fixture data, for its tests and lab entries: no API. */
import type { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { AlertFlowRunPublicId } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { appRequestsLayer } from "../../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../../context"
import { RUN } from "../../../../model/alerts/flows/test-fixtures"
import { RefreshAlertFlows, RetrieveAlertFlow, RetrieveAlertFlowRun } from "../../../../queries/alert-flows"
import { FlowRunPageNoDeps } from "./FlowRunPage"

/** A read's answer; `null` never answers (still loading). */
export type FixtureRead<A> = Effect.Effect<A, LoadFailure> | null

/** The fixture run's id as the URL carries it. */
export const RUN_URL_ID = Schema.encodeSync(AlertFlowRunPublicId)(RUN.id)

const fixtureData = (run: FixtureRead<V2AlertFlowRun>, flow: FixtureRead<V2AlertFlow>) =>
	Layer.mergeAll(
		RetrieveAlertFlowRun.toLayer(() => run ?? Effect.never),
		RetrieveAlertFlow.toLayer(() => flow ?? Effect.never),
		RefreshAlertFlows.toLayer(() => Effect.void),
	)

export const flowRunFixtureProps = (orgId: string, runId: string = RUN_URL_ID) => ({
	runId,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", hasAlertFlows: true }),
	media: DESKTOP_MEDIA,
})

/** The page on fixture data with the real app requests, for the shell lab. */
export const flowRunIslandFixturePage = (run: FixtureRead<V2AlertFlowRun>, flow: FixtureRead<V2AlertFlow>) =>
	FlowRunPageNoDeps.pipe(Component.provide([fixtureData(run, flow), ...appRequestsLayer]))
