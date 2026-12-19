import type { V2OnCallSchedule } from "@maple/domain/http/v2"

import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"

import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import {
	checkoutCalendarFeed,
	checkoutOverrides,
	checkoutSchedule,
	checkoutShifts,
	ONCALL_NOW,
	oncallMembers,
} from "../model/shared/oncall-test-fixtures"
import { ORG } from "../../../kit/alert-test-rows"

import { ShowToast } from "../../../app-requests"

import { RefreshScheduleHeader } from "../../../queries/oncall"
import { ENTRY_MODEL, readRangeOf, type ScheduleModel } from "./def"
import { scheduleFixtureProps } from "./fixtures"
import { CreateCalendarFeed, DeleteCalendarFeed, ReadScheduleClock, ScheduleMessage as Msg } from "./messages"
import { SchedulePageNoDeps } from "./SchedulePage"
import { ENGINEER, FEED_ON_SINCE, feedExistsFailure } from "./states"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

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

const expectToast = (s: S, fields: Readonly<{ type: string; title: string }>) => {
	s.expectExact(ShowToast)
	expect(s.pending[0]?.command.args).toMatchObject(fields)
	s.resolve(ShowToast, Component.noop)
}

describe("on-call schedule page, calendar feed", () => {
	const feedOn = () => loaded(checkoutSchedule(ONCALL_NOW, [], FEED_ON_SINCE))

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
