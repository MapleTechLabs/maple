// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The incident page on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option, Stream } from "effect"
import { INCIDENT_ID, NOW } from "../../../../page/kit/alert-test-rows"
import { appRequestsLayer, Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import {
	AlertAnomaly,
	AlertAnomalyTimeseries,
	IncidentInvestigation,
	ListActiveSilences,
	ListIncidentActivity,
	ListIncidentDeliveries,
	ListMonitors,
	ListSlos,
	RetrieveIncidentEscalation,
	RuleChecksSummary,
	RulePreview,
} from "../../../queries/alerts-core"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SaveSilence } from "../silence-dialog/messages"
import { incidentViewOf, silenceScopeOf } from "./derive"
import { ENTRY_MODEL, IncidentDef, type IncidentModel, incidentPageImpl } from "./IncidentPage"
import { CreateInvestigation, ResolveIncident, SetAcknowledged, TrackAcknowledged } from "./messages"
import type { Answer, IncidentAnswers } from "./states"

const read = <A>(answer: Answer<A>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(toLoadFailure(new globalThis.Error(answer.failed)))

const rows = <A>(value: ReadonlyArray<A> | undefined) =>
	value === undefined ? Stream.never : Stream.make({ _tag: "Rows" as const, rows: value })

const fixtureData = (answers: IncidentAnswers) =>
	Layer.mergeAll(
		AlertIncidentRows.toLayer(() => rows(answers.incidents)),
		AlertRuleRows.toLayer(() => rows(answers.rules)),
		AlertRuleStateRows.toLayer(() =>
			answers.states === undefined ? Stream.never : Stream.make(answers.states),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		LoadChartRuntime.toLayer(() => (answers.isChartReady === true ? Effect.succeed({}) : Effect.never)),
		ReadThemeColors.toLayer(() => (answers.isChartReady === true ? Stream.make({}) : Stream.never)),
		ListActiveSilences.toLayer(() => read(answers.silences)),
		ListIncidentDeliveries.toLayer(() => read(answers.deliveries)),
		IncidentInvestigation.toLayer(() => read(answers.investigation)),
		RetrieveIncidentEscalation.toLayer(() => read(answers.escalation)),
		ListIncidentActivity.toLayer(() => read(answers.activity)),
		RuleChecksSummary.toLayer(() => read(answers.checks)),
		RulePreview.toLayer(() =>
			answers.preview === undefined
				? Effect.never
				: "ok" in answers.preview
					? Effect.succeed(answers.preview.ok)
					: Effect.fail({
							message: toLoadFailure(new globalThis.Error(answers.preview.failed)).message,
						}),
		),
		ListSlos.toLayer(() => read(answers.slos)),
		ListMonitors.toLayer(() => read(answers.monitors)),
		AlertAnomaly.toLayer(() => read(answers.anomaly)),
		AlertAnomalyTimeseries.toLayer(() => read(answers.anomalyTimeseries)),
		SetAcknowledged.toLayer(() => Effect.never),
		ResolveIncident.toLayer(() => Effect.never),
		TrackAcknowledged.toLayer(() => Effect.void),
		CreateInvestigation.toLayer(() => Effect.never),
		SaveSilence.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const incidentFixtureLayer = (answers: IncidentAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		ReconnectOrgCollections.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at UTC on a desktop viewport; the session is read when `answers` holds grants. */
export const incidentFixtureProps = (orgId: string, answers: IncidentAnswers) => ({
	incidentId: answers.incidentId ?? INCIDENT_ID,
	context: {
		...fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
		aiCardGate: answers.aiCardGate ?? null,
	},
	media: DESKTOP_MEDIA,
})

/** The Model the answers imply: the clock read at `NOW`, and the dialog `open` names open. */
export const incidentSeed = (answers: IncidentAnswers, nowMs = NOW): IncidentModel => {
	const clocked = { ...ENTRY_MODEL, nowMs, clockMs: nowMs }
	if (answers.open === "resolve") return { ...clocked, resolveOpen: true }
	if (answers.open !== "silence") return clocked
	const view = incidentViewOf({
		incidentId: answers.incidentId ?? INCIDENT_ID,
		incidents: answers.incidents ?? null,
		rules: answers.rules ?? null,
		states: answers.states ?? null,
		nowMs,
	})
	return Option.match(view, {
		onNone: () => clocked,
		onSome: (found) => ({
			...clocked,
			silenceOpen: true,
			silenceOpening: 1,
			silenceScope: silenceScopeOf(found),
		}),
	})
}

/** The page entered over `seed`, its clock already read. */
export const seededIncidentPage = (seed: IncidentModel) =>
	IncidentDef.make({ ...incidentPageImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const incidentIslandFixturePage = (answers: IncidentAnswers) =>
	seededIncidentPage(incidentSeed(answers)).pipe(
		Component.provide([fixtureData(answers), ...appRequestsLayer]),
	)
