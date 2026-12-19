import { Select, SelectEvents } from "@maple/views/kit/Select"

import { toEpochMs } from "@maple/ui/lib/time-format"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import { Locator } from "effect/ui/testing"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Cause, Effect, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { formatShiftEdge } from "../model/shared/oncall-schedules"
import {
	checkoutSchedule,
	checkoutShifts,
	DST_NOW,
	formerMemberId,
	memberId,
	ONCALL_NOW,
	oncallMembers,
} from "../model/shared/oncall-test-fixtures"
import { memberName } from "../model/shared/org-members"
import { msIso } from "../../../kit/alert-time"
import { ShowToast } from "../../../app-requests"
import { RefreshScheduleHeader } from "../../../queries/oncall"
import { ENTRY_MODEL, OVERRIDE_DIALOG_ID, rangeOf, scheduleValueOf } from "./def"
import { CreateOverride, DeleteOverride, ScheduleMessage as Msg } from "./messages"
import { alertDialog, button, dialog, given, inside, link, run, text } from "./scene"
import { failure, MEMBER } from "./states"

const BERLIN = "Europe/Berlin"
const SCHEDULE = checkoutSchedule(ONCALL_NOW)
const rowheader = (name: RegExp) => HtmlLocator.role("rowheader", { name })

const overrideForm = Locator.inside(HtmlLocator.role("dialog"), Locator.tag("form"))

/** The final shifts the page reads on entry at `ONCALL_NOW`. */
const finalShifts = () => {
	const range = rangeOf({ ...ENTRY_MODEL, nowMs: ONCALL_NOW }, SCHEDULE)
	const fromMs = (range?.fromMs ?? 0) - 14 * 86_400_000
	const toMs = (range?.toMs ?? 0) + 14 * 86_400_000
	return { range, shifts: checkoutShifts(ONCALL_NOW, fromMs, toMs).final }
}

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
})
