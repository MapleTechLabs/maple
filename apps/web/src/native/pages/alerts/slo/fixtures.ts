// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO page on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Stream } from "effect"
import { NOW } from "../../../model/kit/alert-test-rows"
import { appRequestsLayer, Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { AlertDestinationRows, RetrieveSlo } from "../../../queries/alerts"
import {
	AlertDestinationsSnapshot,
	AlertIncidentsSnapshot,
	RefreshAlertsSnapshots,
} from "../../../queries/alerts-snapshot"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	RefreshSlo,
	RefreshSloHistory,
	RefreshSloStatus,
	RetrieveSloHistory,
	RetrieveSloStatus,
} from "../../../queries/slo"
import { ENTRY_MODEL, SloDef, type SloModel } from "./def"
import { DeleteSlo, ToggleSloAlerting } from "./messages"
import { sloImpl } from "./SloPage"
import { CHECKOUT, publicSloId, type SloAnswers } from "./states"

const read = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: SloAnswers) =>
	Layer.mergeAll(
		RetrieveSlo.toLayer(() => read(answers.slo)),
		RetrieveSloStatus.toLayer(() => read(answers.status)),
		RetrieveSloHistory.toLayer(() => read(answers.history)),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		AlertIncidentRows.toLayer(() =>
			answers.incidents === undefined
				? Stream.never
				: answers.incidents === "failed"
					? Stream.make({ _tag: "Unavailable" as const })
					: Stream.make({ _tag: "Rows" as const, rows: answers.incidents }),
		),
		AlertIncidentsSnapshot.toLayer(() =>
			answers.incidents === "failed"
				? Effect.fail(toLoadFailure(new Error("Live sync is unavailable.")))
				: Effect.never,
		),
		AlertDestinationsSnapshot.toLayer(() => Effect.never),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		LoadChartRuntime.toLayer(() =>
			answers.charts === "ready"
				? Effect.succeed({})
				: answers.charts === "failed"
					? Effect.fail(toLoadFailure(new Error("offline")))
					: Effect.never,
		),
		ReadThemeColors.toLayer(() => (answers.charts === "ready" ? Stream.make({}) : Stream.never)),
		RefreshSlo.toLayer(() => Effect.void),
		RefreshSloStatus.toLayer(() => Effect.void),
		RefreshSloHistory.toLayer(() => Effect.void),
		RefreshAlertsSnapshots.toLayer(() => Effect.void),
		ToggleSloAlerting.toLayer(() => Effect.never),
		DeleteSlo.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const sloFixtureLayer = (answers: SloAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		ReconnectOrgCollections.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The URL's id: the answers' raw one, the answered SLO's, or the checkout SLO's. */
export const rawSloIdOf = (answers: SloAnswers): string =>
	answers.rawSloId ??
	(answers.slo !== undefined && "ok" in answers.slo ? publicSloId(answers.slo.ok) : publicSloId(CHECKOUT))

/** The page's props in `orgId` at UTC on a desktop viewport, on a session. */
export const sloFixtureProps = (orgId: string, answers: SloAnswers) => ({
	sloId: rawSloIdOf(answers),
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** The Model the answers' edits leave, the clock read at `NOW`. */
export const sloSeed = (answers: SloAnswers, nowMs = NOW): SloModel =>
	Arr.reduce(
		answers.edits ?? [],
		{ ...ENTRY_MODEL, nowMs, isSnapshotRequested: answers.incidents === "failed" },
		(model, edit) =>
			edit === "toggle"
				? { ...model, isTogglingAlerting: true }
				: edit === "delete"
					? { ...model, isDeleteOpen: true }
					: { ...model, isDeleting: true },
	)

/** The page entered over `seed`, its clock already read. */
export const seededSloPage = (seed: SloModel) => SloDef.make({ ...sloImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const sloIslandFixturePage = (answers: SloAnswers) =>
	seededSloPage(sloSeed(answers)).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
