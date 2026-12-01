// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The anomaly page on fixture data, for its tests and lab entries: no API, no writes. */
import type { V2AnomalyIncident, V2AnomalyIncidentTimeseries, V2ErrorIssue } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import {
	GetAnomalyIncident,
	GetAnomalyTimeseries,
	GetErrorIssue,
	ListLinkableIssues,
} from "../../queries/anomalies"
import { ReadSessionGrants } from "../../queries/session-grants"
import { AnomalyDef, anomalyPageImpl, ENTRY_MODEL, loadChartRuntime } from "./AnomalyPage"
import { ANOMALY_ID } from "./fixture-wire"
import { CreateInvestigation, RefreshAnomaly, ResolveIncident, SetIncidentIssue } from "./messages"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type AnomalyAnswers = Readonly<{
	incident: Answer<V2AnomalyIncident>
	timeseries?: Answer<V2AnomalyIncidentTimeseries> | undefined
	linkedIssue?: Answer<V2ErrorIssue> | undefined
	linkIssues?: Answer<ReadonlyArray<V2ErrorIssue>> | undefined
	/** The session's grants; every permission when absent. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
}>

const orNever = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

/** The page's reads answered as given; its writes never answer. */
const fixtureData = (answers: AnomalyAnswers) =>
	Layer.mergeAll(
		GetAnomalyIncident.toLayer(() => orNever(answers.incident)),
		GetAnomalyTimeseries.toLayer(() => orNever(answers.timeseries)),
		GetErrorIssue.toLayer(() => orNever(answers.linkedIssue)),
		ListLinkableIssues.toLayer(() => orNever(answers.linkIssues)),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		RefreshAnomaly.toLayer(() => Effect.void),
		CreateInvestigation.toLayer(() => Effect.never),
		ResolveIncident.toLayer(() => Effect.never),
		SetIncidentIssue.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const anomalyFixtureLayer = (answers: AnomalyAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The fixture anomaly's page props at UTC on a desktop viewport; `grants` makes the page read the session. */
export const anomalyFixtureProps = (
	orgId: string,
	options: Readonly<{ requiresSession?: boolean; aiCardGate?: "trial" | "no_plan" | undefined }> = {},
) => ({
	incidentId: ANOMALY_ID,
	context: {
		...fixtureNativeContext({
			orgId,
			timeZone: "UTC",
			requiresSession: options.requiresSession ?? false,
		}),
		aiCardGate: options.aiCardGate ?? null,
	},
	media: DESKTOP_MEDIA,
})

/**
 * The page on fixture data with the real app requests: its toasts and navigations go out through
 * the island's `Outbox`, as in the app. For the shell lab, which mounts it as an island.
 */
export const anomalyIslandFixturePage = (answers: AnomalyAnswers, seed: AnomalySeed = {}) =>
	seededAnomalyPage(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))

export type AnomalySeed = Partial<typeof ENTRY_MODEL>

/** The page entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededAnomalyPage = (seed: AnomalySeed) =>
	AnomalyDef.make({
		...anomalyPageImpl,
		init: ($) => {
			const model = $.set({ ...ENTRY_MODEL, ...seed })
			return seed.chartRuntime === undefined ? model.run(loadChartRuntime()) : model
		},
	})
