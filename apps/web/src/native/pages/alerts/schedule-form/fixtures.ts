// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule form on fixture data, for its tests and lab entries: no API, no writes. */
import type * as Policy from "@maple/domain/policy"
import type { V2OnCallOverride, V2OnCallSchedule } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import type { OrgMember } from "../../../../page/alerts/shared/org-members"
import type { AlertsScheduleNewSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { SupportedTimeZones } from "../../../queries/alerts"
import {
	BrowserTimeZone,
	ListOrgMembers,
	ListScheduleOverrides,
	RefreshOnCallSchedule,
	RefreshScheduleOverrides,
	RetrieveOnCallSchedule,
} from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ENTRY_MODEL, ScheduleFormDef, type ScheduleFormModel } from "./def"
import { SaveSchedule } from "./messages"
import { scheduleFormImpl } from "./ScheduleFormPage"

/** What each read answers; a missing one never answers (still loading). */
export type ScheduleFormAnswers = Readonly<{
	existing?: Effect.Effect<V2OnCallSchedule, LoadFailure>
	overrides?: Effect.Effect<ReadonlyArray<V2OnCallOverride>, LoadFailure>
	members?: Effect.Effect<ReadonlyArray<OrgMember>, string>
	zone?: string
	zones?: ReadonlyArray<string>
	/** The session's grants; with none the viewer holds every permission (no session). */
	grants?: ReadonlyArray<Policy.Permission> | null
}>

const answer = <A>(value: A | undefined) => (value === undefined ? Effect.never : Effect.succeed(value))

const fixtureData = (answers: ScheduleFormAnswers) =>
	Layer.mergeAll(
		RetrieveOnCallSchedule.toLayer(() => answers.existing ?? Effect.never),
		ListScheduleOverrides.toLayer(() => answers.overrides ?? Effect.never),
		ListOrgMembers.toLayer(() => answers.members ?? Effect.never),
		BrowserTimeZone.toLayer(() => answer(answers.zone)),
		SupportedTimeZones.toLayer(() => answer(answers.zones)),
		ReadSessionGrants.toLayer(() => answer(answers.grants)),
		RefreshOnCallSchedule.toLayer(() => Effect.void),
		RefreshScheduleOverrides.toLayer(() => Effect.void),
		SaveSchedule.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const scheduleFormFixtureLayer = (answers: ScheduleFormAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; the session is read when `answers` has grants. */
export const scheduleFormFixtureProps = (
	orgId: string,
	search: typeof AlertsScheduleNewSearch.Type = {},
	answers: ScheduleFormAnswers = {},
) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: answers.grants !== undefined }),
	media: DESKTOP_MEDIA,
})

/** The page entered with `seed` over its entry Model, its clock read as `seed.nowMs` (no clock read). */
export const seededScheduleForm = (seed: Partial<ScheduleFormModel>) =>
	ScheduleFormDef.make({
		...scheduleFormImpl,
		init: ($) => $.set({ ...ENTRY_MODEL, ...seed }),
		subscriptions: () => [],
	})

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const scheduleFormIslandFixturePage = (
	answers: ScheduleFormAnswers,
	seed: Partial<ScheduleFormModel> = {},
) => seededScheduleForm(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
