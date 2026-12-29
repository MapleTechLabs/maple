import { OnCallScheduleId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect"
import { expect, it } from "vitest"
import { checkoutSchedule, memberId, ONCALL_NOW, scheduleUuid } from "../model/shared/oncall-test-fixtures"
import { formFromSchedule, payloadOf } from "../model/shared/schedule-draft"
import { Navigate } from "../../../app-requests"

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

it("schedule form", async () => {
	// saving with what the API refuses shows each problem and sends nothing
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

	// people rotate in the order picked, move up and down, and the save sends that order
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

	// an edited schedule fills the form, saves back the layers it was read with, and a refusal says why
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

	// layers draw top first, and Move up on the bottom layer makes it the top one in the saved payload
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

	// a member is told which permission changes schedules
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

it("leaving asks only while the schedule differs from the one it opened with", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ existing: SAVED, overrides: [] })
				const name = HtmlLocator.role("textbox", { name: "Name" })
				expect(s.subscriptions).toContain("blocking:false")
				s.type(name, "Payments primary")
				expect(s.subscriptions).toContain("blocking:true")
				s.type(name, SAVED.name)
				expect(s.subscriptions).toContain("blocking:false")
			}),
		),
	).resolves.toBeUndefined())
