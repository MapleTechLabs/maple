// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO form on fixture data, for its tests and lab entries: no API, no writes. */
import type * as Policy from "@maple/domain/policy"
import type { V2Slo } from "@maple/domain/http/v2"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Stream } from "effect"
import type { AlertsSloNewSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { AlertDestinationRows, RecentServiceNames, RetrieveSlo } from "../../../queries/alerts"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { SaveSlo, TrackSloCreated } from "./messages"
import { ENTRY_MODEL, SloFormDef, type SloFormModel, sloFormImpl } from "./SloFormPage"

/** What each read answers; a missing one never answers (still loading). */
export type SloFormAnswers = Readonly<{
	existing?: Effect.Effect<V2Slo, LoadFailure>
	services?: ReadonlyArray<string>
	destinations?: ReadonlyArray<AlertDestinationRow>
	/** The session's grants; with none the viewer holds every permission (no session). */
	grants?: ReadonlyArray<Policy.Permission> | null
	/** The session never answers: the grants read is still loading. */
	isSessionPending?: boolean
}>

const fixtureData = (answers: SloFormAnswers) =>
	Layer.mergeAll(
		RetrieveSlo.toLayer(() => answers.existing ?? Effect.never),
		RecentServiceNames.toLayer(() =>
			answers.services === undefined ? Effect.never : Effect.succeed(answers.services),
		),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined || answers.isSessionPending === true
				? Effect.never
				: Effect.succeed(answers.grants),
		),
		SaveSlo.toLayer(() => Effect.never),
		TrackSloCreated.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const sloFormFixtureLayer = (answers: SloFormAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; the session is read when `answers` has grants. */
export const sloFormFixtureProps = (
	orgId: string,
	search: typeof AlertsSloNewSearch.Type = {},
	answers: SloFormAnswers = {},
) => ({
	search,
	context: fixtureNativeContext({
		orgId,
		timeZone: "UTC",
		requiresSession: answers.grants !== undefined || answers.isSessionPending === true,
	}),
	media: DESKTOP_MEDIA,
})

/** The page entered with `seed` over its entry Model, as if the edits had already been made. */
export const seededSloForm = (seed: Partial<SloFormModel>) =>
	SloFormDef.make({ ...sloFormImpl, init: ($) => $.set({ ...ENTRY_MODEL, ...seed }) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const sloFormIslandFixturePage = (answers: SloFormAnswers, seed: Partial<SloFormModel> = {}) =>
	seededSloForm(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
