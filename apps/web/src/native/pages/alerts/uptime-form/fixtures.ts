// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime form on fixture data, for its tests and lab entries: no API, no writes. */
import type * as Policy from "@maple/domain/policy"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Stream } from "effect"
import type { MonitorAllowance } from "../../../../page/kit/billing/uptime-allowance"
import type { AlertsUptimeNewSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import {
	AlertDestinationRows,
	ReadMonitorAllowance,
	RecentServiceNames,
	RetrieveUptimeMonitor,
	SupportedTimeZones,
} from "../../../queries/alerts"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ENTRY_MODEL, UptimeFormDef, type UptimeFormModel } from "./def"
import { SaveUptimeDraft, TestUptimeDraft, TrackMonitorCreated } from "./messages"
import { uptimeFormImpl } from "./UptimeFormPage"

/** What each read answers; a missing one never answers (still loading). */
export type UptimeFormAnswers = Readonly<{
	existing?: Effect.Effect<V2UptimeMonitor, LoadFailure>
	services?: ReadonlyArray<string>
	timeZones?: ReadonlyArray<string>
	destinations?: ReadonlyArray<AlertDestinationRow>
	allowance?: MonitorAllowance | null
	/** The session's grants; with none the viewer holds every permission (no session). */
	grants?: ReadonlyArray<Policy.Permission> | null
	/** The session never answers: the grants read is still loading. */
	isSessionPending?: boolean
}>

const answer = <A>(value: A | undefined) => (value === undefined ? Effect.never : Effect.succeed(value))

const fixtureData = (answers: UptimeFormAnswers) =>
	Layer.mergeAll(
		RetrieveUptimeMonitor.toLayer(() => answers.existing ?? Effect.never),
		RecentServiceNames.toLayer(() => answer(answers.services)),
		SupportedTimeZones.toLayer(() => answer(answers.timeZones)),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		ReadMonitorAllowance.toLayer(() => answer(answers.allowance)),
		ReadSessionGrants.toLayer(() =>
			answers.isSessionPending === true ? Effect.never : answer(answers.grants),
		),
		SaveUptimeDraft.toLayer(() => Effect.never),
		TestUptimeDraft.toLayer(() => Effect.never),
		TrackMonitorCreated.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const uptimeFormFixtureLayer = (answers: UptimeFormAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; the session is read when `answers` has grants. */
export const uptimeFormFixtureProps = (
	orgId: string,
	search: typeof AlertsUptimeNewSearch.Type = {},
	answers: UptimeFormAnswers = {},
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
export const seededUptimeForm = (seed: Partial<UptimeFormModel>) =>
	UptimeFormDef.make({ ...uptimeFormImpl, init: ($) => $.set({ ...ENTRY_MODEL, ...seed }) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const uptimeFormIslandFixturePage = (
	answers: UptimeFormAnswers,
	seed: Partial<UptimeFormModel> = {},
) => seededUptimeForm(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
