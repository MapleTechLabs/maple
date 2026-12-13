// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule page on fixture data, for its tests and lab entries: no API, no writes. */
import { ceil } from "@maple/math"
import { Component } from "effect/ui"
import { Number as Num, Array as Arr, Effect, Layer, Option } from "effect"
import {
	checkoutCalendarFeed,
	checkoutShifts,
	memberId,
	ONCALL_NOW,
} from "../model/shared/oncall-test-fixtures"
import { localInputOf } from "../model/shared/schedule-draft"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import {
	ListOnCallShifts,
	ListOrgMembers,
	ListScheduleOverrides,
	RefreshAfterOverrideWrite,
	RefreshScheduleHeader,
	RefreshScheduleShifts,
	RetrieveOnCallSchedule,
} from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ENTRY_MODEL, ScheduleDef, type ScheduleModel } from "./def"
import { calendarFeedSince, overrideIssue } from "./derive"
import { CreateCalendarFeed, CreateOverride, DeleteCalendarFeed, DeleteOverride } from "./messages"
import { scheduleImpl } from "./SchedulePage"
import { DEFAULT_RAW_ID, type ScheduleAnswers, type ScheduleEdit } from "./states"

const read = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: ScheduleAnswers) => {
	const nowMs = answers.nowMs ?? ONCALL_NOW
	const { shifts, members } = answers
	return Layer.mergeAll(
		RetrieveOnCallSchedule.toLayer(() => read(answers.schedule)),
		ListOnCallShifts.toLayer(({ fromMs, toMs }) =>
			shifts === undefined
				? Effect.never
				: shifts === "ok"
					? Effect.succeed(checkoutShifts(nowMs, fromMs, toMs))
					: Effect.fail(shifts.failed),
		),
		ListScheduleOverrides.toLayer(() => read(answers.overrides)),
		ListOrgMembers.toLayer(() =>
			members === undefined
				? Effect.never
				: members === "failed"
					? Effect.fail("Clerk is down")
					: Effect.succeed(members),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		RefreshScheduleHeader.toLayer(() => Effect.void),
		RefreshScheduleShifts.toLayer(() => Effect.void),
		RefreshAfterOverrideWrite.toLayer(() => Effect.void),
		CreateOverride.toLayer(() => Effect.never),
		DeleteOverride.toLayer(() => Effect.never),
		CreateCalendarFeed.toLayer(() => Effect.never),
		DeleteCalendarFeed.toLayer(() => Effect.never),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const scheduleFixtureLayer = (answers: ScheduleAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport, on a session. */
export const scheduleFixtureProps = (orgId: string, answers: ScheduleAnswers) => ({
	scheduleId: answers.rawScheduleId ?? DEFAULT_RAW_ID,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

const HOUR_MS = 3_600_000

/** What one edit leaves, as the page's update would. */
const edited = (answers: ScheduleAnswers, model: ScheduleModel, edit: ScheduleEdit): ScheduleModel => {
	const nowMs = model.nowMs ?? 0
	const schedule = answers.schedule !== undefined && "ok" in answers.schedule ? answers.schedule.ok : null
	const timeZone = schedule?.time_zone ?? "UTC"
	switch (edit) {
		case "override": {
			const startMs = Num.multiply(ceil(Num.divideUnsafe(nowMs, HOUR_MS)), HOUR_MS)
			const endMs = Num.sum(startMs, Num.multiply(8, HOUR_MS))
			return {
				...model,
				isOverrideOpen: true,
				overrideDraft: {
					userId: "",
					startsAt: localInputOf(startMs, timeZone),
					endsAt: localInputOf(endMs, timeZone),
					startMs,
					endMs,
				},
				overrideOpenCount: Num.increment(model.overrideOpenCount),
			}
		}
		case "pick":
			return { ...model, overrideDraft: { ...model.overrideDraft, userId: memberId(7) } }
		case "create":
			return Option.isSome(overrideIssue(model.overrideDraft, timeZone, nowMs))
				? { ...model, isShowingOverrideErrors: true }
				: { ...model, isCreatingOverride: true }
		case "create-failed":
			return {
				...model,
				isCreatingOverride: false,
				overrideError: "The override overlaps a freeze window.",
			}
		case "delete": {
			const overrides =
				answers.overrides !== undefined && "ok" in answers.overrides ? answers.overrides.ok : []
			return {
				...model,
				isDeleteOverrideOpen: true,
				confirmDeleteOverrideId: Option.getOrNull(Option.map(Arr.head(overrides), (o) => o.id)),
			}
		}
		case "confirm-delete":
			return { ...model, deletingOverrideId: model.confirmDeleteOverrideId }
		case "feed-create":
		case "feed-confirm":
			return { ...model, isChangingCalendarFeed: true }
		case "feed-made": {
			const feed = checkoutCalendarFeed(nowMs)
			return {
				...model,
				isChangingCalendarFeed: false,
				calendarFeed: {
					url: feed.url,
					createdAt: feed.created_at,
					ended: calendarFeedSince(model.calendarFeed, schedule),
					isConfirmed: false,
				},
			}
		}
		case "feed-replace":
			return { ...model, calendarFeedAction: "replace", isCalendarFeedOpen: true }
		case "feed-off":
			return { ...model, calendarFeedAction: "off", isCalendarFeedOpen: true }
	}
}

/** The Model the answers' week, range and edits leave, the clock read at `nowMs`. */
export const scheduleSeed = (answers: ScheduleAnswers): ScheduleModel => {
	const entered: ScheduleModel = {
		...ENTRY_MODEL,
		nowMs: answers.nowMs ?? ONCALL_NOW,
		weekOffset: answers.weekOffset ?? 0,
		rangeDays: answers.rangeDays ?? ENTRY_MODEL.rangeDays,
	}
	return Arr.reduce(answers.edits ?? [], entered, (model, edit) => edited(answers, model, edit))
}

/** The page entered over `seed`, its clock already read. */
export const seededSchedulePage = (seed: ScheduleModel) =>
	ScheduleDef.make({ ...scheduleImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const scheduleIslandFixturePage = (answers: ScheduleAnswers) =>
	seededSchedulePage(scheduleSeed(answers)).pipe(
		Component.provide([fixtureData(answers), ...appRequestsLayer]),
	)
