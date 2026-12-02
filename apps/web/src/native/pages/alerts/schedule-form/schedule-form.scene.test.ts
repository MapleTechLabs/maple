// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OnCallScheduleId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	checkoutSchedule,
	memberId,
	ONCALL_NOW,
	scheduleUuid,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { formFromSchedule, payloadOf } from "../../../../page/alerts/shared/schedule-draft"
import { Navigate } from "../../../app-requests"
import { RefreshOnCallSchedule } from "../../../queries/oncall"
import { addRestriction } from "./edit"
import { SaveSchedule, ScheduleFormMessage as Msg } from "./messages"
import { button, given, MEMBER, memberNameOf, NEW_FORM, run, text, withPeople } from "./scene"

const SAVED = checkoutSchedule(ONCALL_NOW)
const REFUSED = {
	_tag: "@maple/http/errors/AlertValidationError",
	type: "invalid_request_error",
	code: "invalid_request",
	title: "Invalid request",
	message: "Omar Haddad is no longer a member of this organization.",
	retryable: false,
	recovery: "fix_request",
} as const
const UNREADABLE = {
	_tag: "@maple/http/errors/AlertPersistenceError",
	type: "api_error",
	code: "persistence_error",
	title: "Couldn't read",
	message: "Couldn't read the schedule",
	retryable: false,
	recovery: "retry",
} as const

describe("schedule form", () => {
	it("a new schedule starts on the viewer's zone, today at 09:00, with one weekly layer", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("New schedule")).toExist()
					s.expect(HtmlLocator.role("combobox", { name: "Time zone" })).toHaveValue("Europe/Berlin")
					s.expect(
						HtmlLocator.label("Starts, in Europe/Berlin: the first person holds this shift"),
					).toHaveValue("2026-11-10T09:00")
					s.expect(text("Nobody yet. Add who takes turns.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("saving with what the API refuses shows each problem and sends nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.type(HtmlLocator.label("At"), "25:00")
					s.click(button("Add window"))
					Arr.forEach(["Mon", "Tue", "Wed", "Thu", "Fri"], (day) => {
						s.click(button(day))
					})
					s.click(button("Create schedule"))
					expect(s.pending).toHaveLength(0)
					s.expect(text("Name the schedule")).toExist()
					s.expect(text("Add at least one person")).toExist()
					s.expect(text("Use an HH:MM handoff time")).toExist()
					s.expect(text("Pick at least one day")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("people rotate in the order picked, move up and down, and the save sends that order", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						form: { ...withPeople(NEW_FORM, "l0", 0, 1, 2), name: "Checkout primary" },
					})
					s.click(button(`Move ${memberNameOf(2)} up in layer 1`))
					s.expect(button(`Remove ${memberNameOf(2)} in layer 1`)).toExist()
					s.click(button("Create schedule")).expectExact(SaveSchedule)
					expect(s.pending[0]?.command.args).toMatchObject({
						editingId: null,
						payload: { layers: [{ participants: [memberId(0), memberId(2), memberId(1)] }] },
					})
					s.resolve(SaveSchedule, Msg.SucceededSave({ schedule: SAVED }))
					s.expectExact(Navigate)
					expect(s.pending[0]?.command.args).toMatchObject({
						isReplace: true,
						toast: { type: "success", title: "Schedule created" },
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an edited schedule fills the form, saves back the layers it was read with, and a refusal says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: SAVED, overrides: [] })
					s.expect(text("Edit schedule")).toExist()
					s.click(button("Save changes")).expectExact(SaveSchedule)
					const args = s.pending[0]?.command.args
					expect(args).toMatchObject({
						editingId: Schema.decodeSync(OnCallScheduleId)(scheduleUuid(1)),
					})
					expect(payloadOf(formFromSchedule(SAVED))).toEqual(
						Option.some(Predicate.hasProperty(args, "payload") ? args.payload : null),
					)
					s.resolve(SaveSchedule, Msg.FailedSave({ failure: REFUSED }))
					expect(s.pending).toHaveLength(0)
					s.expect(text("Couldn't save the schedule")).toExist()
					s.expect(text("Omar Haddad is no longer a member of this organization.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("layers draw top first, and Move up on the bottom layer makes it the top one in the saved payload", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: { ...withPeople(NEW_FORM, "l0", 0), name: "Checkout" } })
					s.click(button("Add layer"))
					s.expect(text("Layer 2, on top")).toExist()
					s.expect(text("Layer 1, at the bottom")).toExist()
					s.type(HtmlLocator.role("textbox", { name: "Layer 2, on top" }), "Nights")
					s.click(button("Move layer 1 up"))
					s.expect(HtmlLocator.role("textbox", { name: "Layer 2, on top" })).toHaveValue("Primary")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window's midnight note waits until both times are complete, and equal times run a full day", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: addRestriction(NEW_FORM, "l0") })
					s.expect(text("Ends the next morning")).toExist()
					s.type(HtmlLocator.label("To"), "")
					s.expect(text("Ends the next morning")).toBeAbsent()
					s.expect(text("Same day")).toBeAbsent()
					s.type(HtmlLocator.label("To"), "18:00")
					s.expect(text("Runs 24 hours, to the same time the next day")).toExist()
					s.expect(HtmlLocator.role("group", { name: "Days of window 1 in layer 1" })).toExist()
					s.expect(HtmlLocator.role("group", { name: "Rotation in layer 1" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed load of the edited schedule offers Try again, which reads it again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: UNREADABLE })
					s.click(button(/Try again/u))
						.expectExact(RefreshOnCallSchedule)
						.resolve(RefreshOnCallSchedule, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member is told which permission changes schedules", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: MEMBER })
					s.expect(text(Policy.denialFor("oncall:manage").message)).toExist()
					s.expect(button("Create schedule")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
