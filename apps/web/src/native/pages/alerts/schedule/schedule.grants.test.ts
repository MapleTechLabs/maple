// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	checkoutCalendarFeed,
	checkoutSchedule,
	ONCALL_NOW,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { ShowToast } from "../../../app-requests"
import { RefreshScheduleHeader } from "../../../queries/oncall"
import { CreateCalendarFeed, ScheduleMessage as Msg } from "./messages"
import { button, given, link, run, text } from "./scene"
import { failure, FEED_ON_SINCE, goneFailure, MEMBER } from "./states"

const ONCALL_DENIAL = Policy.denialFor("oncall:manage").message
const ALERTS_DENIAL = Policy.denialFor("alerts:manage").message
const deleteDana = button(/^Delete Dana Kim's override, /u)

describe("on-call schedule page, reads and grants", () => {
	it("an id that is not a schedule's reads nothing and says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						rawScheduleId: "not-a-schedule",
						members: null,
						schedule: null,
						overrides: null,
					})
					s.expect(text("Schedule not found")).toExist()
					s.expect(link("Back to on-call")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a deleted schedule is not found; any other failure offers Try again, which reads it alone", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ schedule: goneFailure, overrides: null, shifts: null })
					s.expect(text("Schedule not found")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ schedule: failure, overrides: null, shifts: null })
					s.expect(text("Couldn't load the schedule")).toExist()
					s.click(button("Try again")).expectExact(RefreshScheduleHeader)
					s.resolve(RefreshScheduleHeader, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member reads the calendar and sees adding, editing, deleting and the feed locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: MEMBER })
					s.expect(button("Add override")).toBeDisabled()
					s.expect(button("Edit schedule")).toBeDisabled()
					s.expect(link("Edit schedule")).toBeAbsent()
					s.expect(deleteDana).toBeDisabled()
					s.expect(button("Create calendar link")).toBeDisabled()
					s.expect(HtmlLocator.role("group", { name: ONCALL_DENIAL })).toExist()
					s.expect(HtmlLocator.role("group", { name: ALERTS_DENIAL })).toExist()
					// The note says the viewer's zone, and nothing about picking a shift.
					s.expect(text("Your time zone is UTC.")).toExist()
					s.expect(text("Pick a shift in the final row")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a role holding only Manage on-call edits overrides, and the feed stays locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: Policy.grantsOf(["org:custom"], ["oncall:manage"]) })
					s.expect(link("Edit schedule")).toExist()
					s.expect(button("Add override")).toBeDisabled(false)
					s.expect(deleteDana).toBeDisabled(false)
					s.expect(button("Create calendar link")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a role holding only Manage alerts makes the calendar link, and overrides stay locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: Policy.grantsOf(["org:custom"], ["alerts:manage"]) })
					s.expect(button("Add override")).toBeDisabled()
					s.click(button("Create calendar link")).expectExact(CreateCalendarFeed)
					s.resolve(CreateCalendarFeed, Msg.FailedCreateCalendarFeed({ failure })).expectExact(
						ShowToast,
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("without a session (self-hosted) every control is open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ isSelfHosted: true })
					s.expect(link("Edit schedule")).toExist()
					s.expect(button("Add override")).toBeDisabled(false)
					s.expect(deleteDana).toBeDisabled(false)
					s.expect(button("Create calendar link")).toBeDisabled(false)
					s.expect(text("Pick a shift in the final row to cover it with an override.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("on-call schedule page, calendar feed section", () => {
	it("a schedule without a feed offers one link to make", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("Calendar feed")).toExist()
					s.expect(text("anyone who has it can see who is on call")).toExist()
					s.expect(button("Create calendar link")).toBeDisabled(false)
					s.expect(button("Replace link")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a link just made is shown once, with replace and turn off", async () => {
		const feed = checkoutCalendarFeed(ONCALL_NOW)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						model: {
							calendarFeed: {
								url: feed.url,
								createdAt: feed.created_at,
								ended: null,
								isConfirmed: false,
							},
						},
					})
					s.expect(HtmlLocator.role("textbox")).toHaveValue(feed.url)
					s.expect(text("is not shown again")).toExist()
					s.expect(button("Replace link")).toExist()
					s.expect(button("Turn off")).toExist()
					s.expect(button("Create calendar link")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a feed that is on says since when, never the link, and Replace asks first", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ schedule: checkoutSchedule(ONCALL_NOW, [], FEED_ON_SINCE) })
					s.expect(text("A calendar link was made on ")).toExist()
					s.expect(HtmlLocator.role("textbox")).toBeAbsent()
					s.click(button("Replace link")).expectNone()
					s.expect(
						HtmlLocator.role("alertdialog", { name: "Replace the calendar link?" }),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
