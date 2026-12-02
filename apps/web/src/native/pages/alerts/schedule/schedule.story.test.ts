// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { zonedDayStart } from "@maple/views/kit/ShiftTimeline"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import {
	checkoutCalendarFeed,
	checkoutOverrides,
	checkoutSchedule,
	checkoutShifts,
	memberId,
	ONCALL_NOW,
	oncallMembers,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { msIso } from "../../../../page/kit/alert-time"
import { ShowToast } from "../../../app-requests"
import { FocusCoverageGap } from "../../../kit/CoveragePreview"
import { RefreshScheduleHeader } from "../../../queries/oncall"
import { ENTRY_MODEL, rangeOf, readRangeOf, type ScheduleModel } from "./def"
import { scheduleFixtureProps } from "./fixtures"
import {
	CreateCalendarFeed,
	CreateOverride,
	DeleteCalendarFeed,
	ReadScheduleClock,
	ScheduleMessage as Msg,
} from "./messages"
import { SchedulePageNoDeps } from "./SchedulePage"
import { ENGINEER, FEED_ON_SINCE, feedExistsFailure, failure } from "./states"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const BERLIN = "Europe/Berlin"

/** The checkout schedule with every read answered, its clock read at `ONCALL_NOW`. */
const loaded = (
	schedule: V2OnCallSchedule = checkoutSchedule(ONCALL_NOW),
	model: Partial<ScheduleModel> = {},
) =>
	Effect.gen(function* () {
		const s = yield* Story.make(SchedulePageNoDeps, scheduleFixtureProps(ORG, {}))
		s.expectExact(ReadScheduleClock).resolve(ReadScheduleClock, Msg.ReadClock({ nowMs: ONCALL_NOW }))
		const seed: ScheduleModel = { ...ENTRY_MODEL, nowMs: ONCALL_NOW, ...model }
		const range = readRangeOf(seed, schedule)
		s.given(seed, {
			schedule,
			overrides: checkoutOverrides(ONCALL_NOW),
			members: oncallMembers,
			grants: ENGINEER,
			shifts: checkoutShifts(ONCALL_NOW, range?.fromMs ?? 0, range?.toMs ?? 0),
		})
		return s
	})

type S = Effect.Success<ReturnType<typeof loaded>>

const decodeRange = Schema.decodeUnknownSync(Schema.Struct({ fromMs: Schema.Number, toMs: Schema.Number }))

const shiftsRange = (s: S) =>
	decodeRange(Option.getOrThrow(Arr.findFirst(s.queryInfo, (entry) => entry.name === "shifts")).args)

/** Opens the dialog over a shift, picks member 7 and creates: the create's payload. */
const createOver = (s: S, startMs: number, endMs: number, edit?: string) => {
	s.send(Msg.ClickedShift({ startMs, endMs })).send(Msg.ChangedOverrideUser({ value: memberId(7) }))
	if (edit !== undefined) s.send(Msg.ChangedOverrideStart({ value: edit }))
	s.send(Msg.ClickedCreateOverride()).expectExact(CreateOverride)
	const args = s.pending[0]?.command.args
	s.resolve(CreateOverride, Msg.FailedCreateOverride({ openCount: s.model.overrideOpenCount, failure }))
	return args
}

const expectToast = (s: S, fields: Readonly<{ type: string; title: string }>) => {
	s.expectExact(ShowToast)
	expect(s.pending[0]?.command.args).toMatchObject(fields)
	s.resolve(ShowToast, Component.noop)
}

describe("on-call schedule page, overrides from the calendar", () => {
	it("an override over a shift crossing the week's edge covers the whole shift, not the drawn part", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					const weekEnd = rangeOf(s.model, checkoutSchedule(ONCALL_NOW))?.toMs ?? 0
					const { fromMs, toMs } = shiftsRange(s)
					const crossing = Option.getOrThrow(
						Arr.findFirst(
							checkoutShifts(ONCALL_NOW, fromMs, toMs).final,
							(shift) =>
								toEpochMs(shift.starts_at) < weekEnd && toEpochMs(shift.ends_at) > weekEnd,
						),
					)
					expect(
						createOver(s, toEpochMs(crossing.starts_at), toEpochMs(crossing.ends_at)),
					).toMatchObject({
						payload: {
							user_id: memberId(7),
							starts_at: crossing.starts_at,
							ends_at: crossing.ends_at,
						},
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an override opened on an instant with seconds sends that instant back while its text is untouched", async () => {
		const startMs = Date.UTC(2026, 10, 12, 8, 0, 30)
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					expect(createOver(s, startMs, startMs + 3_600_000)).toMatchObject({
						payload: { starts_at: "2026-11-12T08:00:30.000Z" },
					})
					expect(createOver(s, startMs, startMs + 3_600_000, "2026-11-12T10:00")).toMatchObject({
						payload: { starts_at: "2026-11-12T09:00:00.000Z" },
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a final shift opens an override for its range on the schedule's clock; the create sends UTC", async () => {
		const fromMs = zonedDayStart(ONCALL_NOW, BERLIN, 2)
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.send(Msg.ClickedShift({ startMs: fromMs, endMs: fromMs + 8 * 3_600_000 }))
					expect(s.model.overrideDraft.startsAt).toBe("2026-11-12T00:00")
					expect(createOver(s, fromMs, fromMs + 8 * 3_600_000)).toMatchObject({
						payload: { starts_at: msIso(fromMs), ends_at: msIso(fromMs + 8 * 3_600_000) },
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an ended shift opens nothing, and a create answered after a reopen settles nothing", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.send(
						Msg.ClickedShift({ startMs: ONCALL_NOW - 7_200_000, endMs: ONCALL_NOW - 3_600_000 }),
					)
					expect(s.model.isOverrideOpen).toBe(false)
					s.send(Msg.ClickedNewOverride()).send(Msg.ChangedOverrideUser({ value: memberId(7) }))
					s.send(Msg.ClickedCreateOverride()).expectExact(CreateOverride)
					// The answer to an earlier opening leaves this one as it is.
					s.resolve(CreateOverride, Msg.SucceededCreateOverride({ openCount: 0 })).expectNone()
					expect(s.model.isCreatingOverride).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("weeks and the range move the shifts read; a gap focuses its bar", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					const first = shiftsRange(s)
					s.send(Msg.ClickedNextWeek()).keepPending("shifts")
					expect(shiftsRange(s).fromMs - first.fromMs).toBe(7 * 86_400_000)
					// Back on this week its shifts are already read.
					s.send(Msg.ClickedPreviousWeek())
					s.send(Msg.ClickedPreviousWeek()).keepPending("shifts")
					expect(s.model.weekOffset).toBe(-1)
					s.send(Msg.ClickedThisWeek())
					expect(shiftsRange(s)).toEqual(first)
					s.send(Msg.PickedRange({ days: "28" })).keepPending("shifts")
					expect(shiftsRange(s).toMs - first.toMs).toBe(14 * 86_400_000)
					s.send(Msg.ClickedGap({ index: 0 })).expectExact(FocusCoverageGap)
					s.resolve(FocusCoverageGap, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("on-call schedule page, calendar feed", () => {
	const feedOn = () => loaded(checkoutSchedule(ONCALL_NOW, [], FEED_ON_SINCE))

	it("making the link sends one request, keeps the link once made, and says when it fails", async () => {
		const feed = checkoutCalendarFeed(ONCALL_NOW)
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.send(Msg.ClickedCreateCalendarFeed()).expectExact(CreateCalendarFeed)
					// A plain create never asks to replace: only the confirmed question does.
					expect(s.pending[0]?.command.args).toMatchObject({ replace: false })
					// A second click while the request runs sends nothing new.
					s.keepPending(CreateCalendarFeed)
					s.send(Msg.ClickedCreateCalendarFeed()).expectExact(CreateCalendarFeed)
					s.resolve(CreateCalendarFeed, Msg.SucceededCreateCalendarFeed({ feed }))
					expectToast(s, { type: "success", title: "Calendar link created" })
					expect(s.model.calendarFeed?.url).toBe(feed.url)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.send(Msg.ClickedCreateCalendarFeed()).expectExact(CreateCalendarFeed)
					s.resolve(CreateCalendarFeed, Msg.FailedCreateCalendarFeed({ failure }))
					expectToast(s, { type: "error", title: "Couldn't create the calendar link" })
					expect([s.model.isChangingCalendarFeed, s.model.calendarFeed]).toEqual([false, null])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("replacing and turning off ask first; the confirm sends the change", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* feedOn()
					s.send(Msg.ClickedReplaceCalendarFeed()).expectNone()
					expect(s.model.isCalendarFeedOpen).toBe(true)
					s.send(Msg.ClickedConfirmCalendarFeed()).expectExact(CreateCalendarFeed)
					expect(s.pending[0]?.command.args).toMatchObject({ replace: true })
					s.resolve(
						CreateCalendarFeed,
						Msg.SucceededCreateCalendarFeed({ feed: checkoutCalendarFeed() }),
					)
					expectToast(s, { type: "success", title: "Calendar link created" })
					expect(s.model.calendarFeed?.ended).toBe(FEED_ON_SINCE)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* feedOn()
					s.send(Msg.ClickedTurnOffCalendarFeed()).send(Msg.ClickedConfirmCalendarFeed())
					s.expectExact(DeleteCalendarFeed).resolve(
						DeleteCalendarFeed,
						Msg.SucceededDeleteCalendarFeed(),
					)
					expectToast(s, { type: "success", title: "Calendar link turned off" })
					// Shown as off before the schedule is read again.
					expect(s.model.isCalendarFeedOpen).toBe(false)
					expect(s.model.calendarFeed).toMatchObject({
						url: null,
						createdAt: null,
						ended: FEED_ON_SINCE,
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("leaving the question sends nothing, and it cannot be left while the change runs", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* feedOn()
					s.send(Msg.ClickedReplaceCalendarFeed())
						.send(Msg.RequestedCloseCalendarFeedDialog())
						.expectNone()
					expect([s.model.isCalendarFeedOpen, s.model.calendarFeed]).toEqual([false, null])
					// A confirm after leaving has no question to answer.
					s.send(Msg.ClickedConfirmCalendarFeed()).expectNone()
					s.send(Msg.ClickedReplaceCalendarFeed()).send(Msg.ClickedConfirmCalendarFeed())
					s.expectExact(CreateCalendarFeed).keepPending(CreateCalendarFeed)
					// While the replace runs the question stays, so its answer is seen.
					s.send(Msg.RequestedCloseCalendarFeedDialog())
					expect([s.model.isCalendarFeedOpen, s.model.isChangingCalendarFeed]).toEqual([true, true])
					s.resolve(CreateCalendarFeed, Msg.FailedCreateCalendarFeed({ failure }))
					expectToast(s, { type: "error", title: "Couldn't create the calendar link" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a link someone else made since replaces what this page thought of the feed", async () => {
		const feed = checkoutCalendarFeed(ONCALL_NOW)
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.send(Msg.ClickedCreateCalendarFeed())
					s.resolve(CreateCalendarFeed, Msg.SucceededCreateCalendarFeed({ feed }))
					expectToast(s, { type: "success", title: "Calendar link created" })
					const read = (createdAt?: string) =>
						s.send(Msg.ReadSchedule({ schedule: checkoutSchedule(ONCALL_NOW, [], createdAt) }))
					// A read that left before the link was made still says off: the link stays.
					read()
					expect(s.model.calendarFeed?.url).toBe(feed.url)
					// The same link, read back: still shown, and now confirmed.
					read(feed.created_at)
					expect(s.model.calendarFeed?.isConfirmed).toBe(true)
					// Once a read has shown the link, a read that says off means someone turned it off.
					read()
					expect(s.model.calendarFeed).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a create that finds someone else's link replaces nothing, reads the schedule and says so", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.send(Msg.ClickedCreateCalendarFeed())
					s.resolve(
						CreateCalendarFeed,
						Msg.FailedCreateCalendarFeed({ failure: feedExistsFailure }),
					)
					s.expectExact(RefreshScheduleHeader, ShowToast)
					expect(s.pending[1]?.command.args).toMatchObject({
						type: "error",
						title: "This schedule already has a calendar link",
					})
					s.resolve(RefreshScheduleHeader, Component.noop).resolve(ShowToast, Component.noop)
					expect(s.model.isChangingCalendarFeed).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
