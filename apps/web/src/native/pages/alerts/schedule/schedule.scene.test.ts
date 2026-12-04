// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { OnCallScheduleId } from "@maple/domain/http"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import { Locator } from "effect/ui/testing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Cause, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { editScheduleHref, formatShiftEdge } from "../../../model/alerts/shared/oncall-schedules"
import {
	checkoutSchedule,
	checkoutShifts,
	DST_NOW,
	formerMemberId,
	memberId,
	ONCALL_NOW,
	oncallMembers,
	scheduleUuid,
} from "../../../model/alerts/shared/oncall-test-fixtures"
import { memberName } from "../../../model/alerts/shared/org-members"
import { msIso } from "../../../model/kit/alert-time"
import { ShowToast } from "../../../app-requests"
import {
	RefreshAfterOverrideWrite,
	RefreshScheduleHeader,
	RefreshScheduleShifts,
} from "../../../queries/oncall"
import { ENTRY_MODEL, OVERRIDE_DIALOG_ID, rangeOf, scheduleValueOf } from "./def"
import { CreateOverride, DeleteOverride, ScheduleMessage as Msg } from "./messages"
import { alertDialog, button, dialog, given, inside, link, run, text } from "./scene"
import { failure, MEMBER } from "./states"

const BERLIN = "Europe/Berlin"
const SCHEDULE = checkoutSchedule(ONCALL_NOW)
const rowheader = (name: RegExp) => HtmlLocator.role("rowheader", { name })
const whoCovers = HtmlLocator.label("Who covers")
const overrideForm = Locator.inside(HtmlLocator.role("dialog"), Locator.tag("form"))

/** The final shifts the page reads on entry at `ONCALL_NOW`. */
const finalShifts = () => {
	const range = rangeOf({ ...ENTRY_MODEL, nowMs: ONCALL_NOW }, SCHEDULE)
	const fromMs = (range?.fromMs ?? 0) - 14 * 86_400_000
	const toMs = (range?.toMs ?? 0) + 14 * 86_400_000
	return { range, shifts: checkoutShifts(ONCALL_NOW, fromMs, toMs).final }
}

const decodeRange = Schema.decodeUnknownSync(Schema.Struct({ fromMs: Schema.Number, toMs: Schema.Number }))

/** The range the shifts query reads now. */
const shiftsRange = (info: ReadonlyArray<{ readonly name: string; readonly args: unknown }>) =>
	decodeRange(Option.getOrThrow(Arr.findFirst(info, (entry) => entry.name === "shifts")).args)

/** The CreateOverride the page sent, by its payload. */
const sentPayload = (pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>) =>
	pending[0]?.command.args

describe("on-call schedule page", () => {
	it("the week reads each layer and the final row in the schedule's zone, noting the viewer's", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("Checkout primary")).toExist()
					s.expect(
						text(
							"Your time zone is UTC. Pick a shift in the final row to cover it with an override.",
						),
					).toExist()
					s.expect(rowheader(/Final schedule/u)).toExist()
					s.expect(rowheader(/Weeknights/u)).toExist()
					s.expect(button(/^Override: Ana Souza, Wed,? 11 Nov/u)).toExist()
					s.expect(text("Upcoming overrides")).toExist()
					s.expect(button(/^Delete Dana Kim's override, /u)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("participants who left are named, with what happens to their shifts and a link to edit the rotation", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						schedule: checkoutSchedule(ONCALL_NOW, [memberId(0), formerMemberId]),
					})
					s.expect(text("Ben Brook and a former member left the org")).toExist()
					s.expect(
						text("Their shifts pass to the next person in the rotation who is still in the org"),
					).toExist()
					s.expect(link("Edit the schedule")).toHaveAttribute(
						"href",
						editScheduleHref(Schema.decodeSync(OnCallScheduleId)(scheduleUuid(1))),
					)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ schedule: checkoutSchedule(ONCALL_NOW, [formerMemberId]) })
					s.expect(text("A former member left the org")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a schedule whose participants are all members says nothing about anyone leaving", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("left the org")).toBeAbsent()
					s.expect(text("Their shifts pass")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member who cannot edit is told who can take the departed out of the rotation", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						grants: MEMBER,
						schedule: checkoutSchedule(ONCALL_NOW, [formerMemberId]),
					})
					s.expect(text("A former member left the org")).toExist()
					s.expect(text("An org admin or engineer can edit the schedule")).toExist()
					s.expect(link("Edit the schedule")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the calendar's heading carries the whole schedule name as its title, for a name too long to show", async () => {
		const name = `checkout-primary-${Str.repeat(120)("x")}`
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ schedule: { ...SCHEDULE, name } })
					s.expect(HtmlLocator.role("heading", { name: `Shifts for ${name}` })).toHaveAttribute(
						"title",
						`Shifts for ${name}`,
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the DST week runs Thursday to Wednesday on the Berlin clock, through the fall-back Sunday", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ nowMs: DST_NOW, schedule: checkoutSchedule(DST_NOW) })
					s.expect(text("Sun 25")).toExist()
					s.expect(text("22 Oct to 4 Nov")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("moving a week reads that week's shifts and shows a skeleton, not last week's bars, until they land", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Next week"))
					s.expect(button("Today")).toBeDisabled(false)
					s.expect(text("17 Nov to 30 Nov")).toExist()
					s.expect(rowheader(/Final schedule/u)).toBeAbsent()
					const { fromMs, toMs } = shiftsRange(s.queryInfo)
					// The next week's 14 days, read 14 days past either edge.
					expect(toMs - fromMs).toBe(42 * 86_400_000)
					s.loaded("shifts", checkoutShifts(ONCALL_NOW, fromMs, toMs))
					s.expect(rowheader(/Final schedule/u)).toExist()
					s.click(button("Today"))
					s.expect(button("Today")).toBeDisabled()
					s.expect(text("10 Nov to 23 Nov")).toExist()
					s.keepPending("shifts")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the header's on-call is read again after its handoff passes, and after an override is written", async () => {
		const handoff = toEpochMs(SCHEDULE.on_call_now?.ends_at ?? "")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.subscription(
						"schedule-clock:true",
						Msg.ReadClock({ nowMs: handoff - 60_000 }),
					).expectNone()
					s.subscription("schedule-clock:true", Msg.ReadClock({ nowMs: handoff })).expectExact(
						RefreshScheduleHeader,
					)
					s.resolve(RefreshScheduleHeader, Component.noop)
					s.click(button("Add override"))
					s.childEmit(
						Select,
						`${OVERRIDE_DIALOG_ID}-person`,
						SelectEvents.ChangedValue({ value: memberId(7) }),
					)
					s.submit(overrideForm).expectExact(CreateOverride)
					s.resolve(CreateOverride, Msg.SucceededCreateOverride({ openCount: 1 })).expectExact(
						RefreshAfterOverrideWrite,
						ShowToast,
					)
					expect(s.pending[1]?.command.args).toMatchObject({
						type: "success",
						title: "Override created",
					})
					s.resolve(RefreshAfterOverrideWrite, Component.noop).resolve(ShowToast, Component.noop)
					s.expect(dialog).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed header re-read keeps the last schedule and tries again on the five-minute clock", async () => {
		const handoff = toEpochMs(SCHEDULE.on_call_now?.ends_at ?? "")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.subscription("schedule-clock:true", Msg.ReadClock({ nowMs: handoff })).expectExact(
						RefreshScheduleHeader,
					)
					s.resolve(RefreshScheduleHeader, Component.noop)
					// No new answer since the ask: the next ticks wait out the max age.
					s.subscription(
						"schedule-clock:true",
						Msg.ReadClock({ nowMs: handoff + 30_000 }),
					).expectNone()
					s.expect(HtmlLocator.role("heading", { name: "Checkout primary" })).toExist()
					s.subscription(
						"schedule-clock:true",
						Msg.ReadClock({ nowMs: handoff + 6 * 60_000 }),
					).expectExact(RefreshScheduleHeader)
					s.resolve(RefreshScheduleHeader, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
		// A failed re-read keeps the schedule it had.
		const kept = AsyncResult.failure<V2OnCallSchedule, LoadFailure>(Cause.fail(failure), {
			previousSuccess: Option.some(AsyncResult.success(SCHEDULE)),
		})
		expect(scheduleValueOf(kept)).toBe(SCHEDULE)
	})

	it("a failed shifts read waits for Try again instead of retrying every clock tick", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ shifts: failure })
					s.expect(text("Couldn't load the shifts")).toExist()
					s.subscription(
						"schedule-clock:true",
						Msg.ReadClock({ nowMs: ONCALL_NOW + 30_000 }),
					).expectNone()
					s.click(button("Try again")).expectExact(RefreshScheduleShifts)
					s.resolve(RefreshScheduleShifts, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an override without a person says what is missing and sends nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Add override"))
					s.submit(overrideForm).expectNone()
					s.expect(inside(dialog, text("Pick who covers the shift"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed overrides read offers Try again, which reads them again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ overrides: failure })
					s.expect(text("Couldn't load the overrides")).toExist()
					s.click(button("Try again")).expectExact(RefreshAfterOverrideWrite)
					s.resolve(RefreshAfterOverrideWrite, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("deleting an override asks first, sends one delete, and says when it fails", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button(/^Delete Dana Kim's override, /u)).expectNone()
					s.expect(inside(alertDialog, text("Delete Dana Kim's override?"))).toExist()
					s.click(inside(alertDialog, button("Delete override"))).expectExact(DeleteOverride)
					// While it runs the confirm is held: a second click cannot send another.
					s.keepPending(DeleteOverride)
						.expect(inside(alertDialog, button("Delete override")))
						.toBeDisabled()
					s.resolve(
						DeleteOverride,
						Msg.FailedDeleteOverride({
							failure: { ...failure, message: "The override no longer exists." },
						}),
					).expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't delete the override",
					})
					s.resolve(ShowToast, Component.noop)
					s.expect(alertDialog).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an ended shift is a read-only bar; a running one opens an override from now to its real end", async () => {
		const { range, shifts } = finalShifts()
		const weekStart = range?.fromMs ?? 0
		const ended = Option.getOrThrow(
			Arr.findFirst(
				shifts,
				(shift) => toEpochMs(shift.starts_at) >= weekStart && toEpochMs(shift.ends_at) <= ONCALL_NOW,
			),
		)
		const running = Option.getOrThrow(
			Arr.findFirst(
				shifts,
				(shift) => toEpochMs(shift.starts_at) <= ONCALL_NOW && ONCALL_NOW < toEpochMs(shift.ends_at),
			),
		)
		const nameOf = (shift: typeof ended) =>
			`${memberName(oncallMembers, shift.user_id)}, ${formatShiftEdge(toEpochMs(shift.starts_at), BERLIN)} to ${formatShiftEdge(toEpochMs(shift.ends_at), BERLIN)}`
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(HtmlLocator.role("img", { name: nameOf(ended) })).toExist()
					s.expect(button(nameOf(ended))).toBeAbsent()
					s.click(button(nameOf(running)))
					s.childEmit(
						Select,
						`${OVERRIDE_DIALOG_ID}-person`,
						SelectEvents.ChangedValue({ value: memberId(7) }),
					)
					s.submit(overrideForm).expectExact(CreateOverride)
					expect(sentPayload(s.pending)).toMatchObject({
						payload: {
							user_id: memberId(7),
							starts_at: msIso(ONCALL_NOW),
							ends_at: running.ends_at,
						},
					})
					s.resolve(CreateOverride, Msg.FailedCreateOverride({ openCount: 1, failure }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the override form says the members did not load, rather than asking to pick nobody", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ members: "failed" })
					s.click(button("Add override"))
					s.expect(text("Couldn't load members, try reloading the page")).toExist()
					s.expect(whoCovers).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the calendar summarises coverage like the editor, with a range switch that reads the new range", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("Covered in this period")).toExist()
					s.expect(HtmlLocator.role("group", { name: "Range" })).toExist()
					s.click(inside(HtmlLocator.role("group", { name: "Range" }), button("4 weeks")))
					// A wider range draws a skeleton, not the old shifts as one long gap, until they land.
					s.expect(text("10 Nov to 7 Dec")).toExist()
					s.expect(rowheader(/Final schedule/u)).toBeAbsent()
					s.expect(text("gap")).toBeAbsent()
					s.expect(text("Covered")).toBeAbsent()
					const { fromMs, toMs } = shiftsRange(s.queryInfo)
					expect(toMs - fromMs).toBe((28 + 28) * 86_400_000)
					s.loaded("shifts", checkoutShifts(ONCALL_NOW, fromMs, toMs))
					s.expect(rowheader(/Final schedule/u)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a range that has wholly passed says its gaps are not checked, not that it was covered", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ model: { weekOffset: -2 } })
					s.expect(text("27 Oct to 9 Nov")).toExist()
					s.expect(text("Past shifts. Gaps are only checked from now.")).toExist()
					s.expect(text("Covered")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
