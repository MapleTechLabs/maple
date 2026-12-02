// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { OnCallScheduleId } from "@maple/domain/http"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { chainDestinations } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { SCHEDULE_IN_USE_CODE } from "../../../../page/alerts/shared/oncall-schedules"
import {
	checkoutSchedule,
	formerMemberId,
	memberId,
	mixedTargetChain,
	ONCALL_NOW,
	oncallMembers,
	populatedSchedules,
	scheduleUuid,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { incidentRow, ruleRow } from "../../../../page/kit/alert-test-rows"
import type { AlertsTab } from "../../../../route/search"
import { RefreshHubReads } from "../../../queries/alerts-hub"
import { scheduleMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, given, inside, link, run, story, text } from "./scene"
import { ENGINEER, LOADED, MEMBER } from "./states"
import { DeleteSchedule } from "./writes"

/** A custom role that holds Manage on-call schedules and nothing else. */
const ONCALL_ONLY = Policy.grantsOf(["org:custom"], ["oncall:manage"])
const SCHEDULES = populatedSchedules(ONCALL_NOW)
const HOUR = 3_600_000
const SCHEDULE_1 = Schema.decodeSync(OnCallScheduleId)(scheduleUuid(1))
const region = (name: string) => HtmlLocator.role("region", { name })

const answersOn = (
	tab: AlertsTab,
	grants: ReadonlyArray<Policy.Permission>,
	schedules: ReadonlyArray<V2OnCallSchedule> | null,
) => ({
	...LOADED,
	at: { tab },
	grants,
	members: oncallMembers,
	destinations: chainDestinations,
	rules: [ruleRow(1), ruleRow(2)],
	states: [],
	incidents: [incidentRow()],
	chains: { ok: [mixedTargetChain(chainDestinations[0]?.id ?? "")] },
	schedules: schedules === null ? undefined : { ok: schedules },
	model: { nowMs: ONCALL_NOW },
})

const onTab = (
	tab: AlertsTab,
	grants: ReadonlyArray<Policy.Permission>,
	schedules: ReadonlyArray<V2OnCallSchedule> | null,
) => given(answersOn(tab, grants, schedules))

/** The schedule row (`listitem`) that names `name`. */
const row = (name: string) =>
	Locator.make(`row ${name}`, (root) =>
		Arr.filter(
			Locator.elements(root),
			(node) =>
				HtmlLocator.roleOf(root, node) === "listitem" && Str.includes(name)(Locator.textOf(node)),
		),
	)

describe("alerts hub, on-call schedules", () => {
	it("an org without schedules learns what one is and can create the first", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("on-call", ENGINEER, [])
					s.expect(text("No on-call schedules yet")).toExist()
					s.expect(text(/people take turns in layers/u)).toExist()
					s.expect(link("Create schedule")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each schedule names its zone, who is on call until when, and the next handoff", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("on-call", ENGINEER, SCHEDULES)
					s.expect(text("Checkout primary")).toExist()
					s.expect(text("Europe/Berlin · 3 layers")).toExist()
					s.expect(text("Sofia Alvarez")).toExist()
					s.expect(text(/^until Tue,? 10 Nov,? 17:00$/u)).toExist()
					s.expect(text("Hands off in 5h 30m")).toExist()
					s.expect(text("Nobody on call")).toExist()
					s.expect(link("New schedule")).toExist()
					s.expect(button("Actions for Checkout primary")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a schedule with gaps ahead or a participant who left says so on its row, a healthy one says nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("on-call", ENGINEER, SCHEDULES)
					s.expect(inside(row("Weekend coverage"), text("3 gaps in the next 14 days"))).toExist()
					s.expect(inside(row("Weekend coverage"), text(/left the org/u))).toBeAbsent()
					s.expect(
						inside(row("Platform secondary"), text("A former member left the org")),
					).toExist()
					s.expect(inside(row("Platform secondary"), text(/gaps? in the next/u))).toBeAbsent()
					s.expect(inside(row("Checkout primary"), text(/gaps? in the next/u))).toBeAbsent()
					s.expect(inside(row("Checkout primary"), text(/left the org/u))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the row names a participant who left while the member list still does, and counts several", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const one = yield* onTab("on-call", ENGINEER, [
						checkoutSchedule(ONCALL_NOW, [memberId(0)]),
					])
					one.expect(text("Ben Brook left the org")).toExist()
					const two = yield* onTab("on-call", ENGINEER, [
						checkoutSchedule(ONCALL_NOW, [memberId(0), formerMemberId]),
					])
					two.expect(text("2 people left the org")).toExist()
					two.expect(text("Ben Brook left the org")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a single gap ahead reads in the singular", async () => {
		const weekends = Option.getOrThrow(
			Arr.findFirst(SCHEDULES, (schedule) => schedule.name === "Weekend coverage"),
		)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("on-call", ENGINEER, [
						{ ...weekends, coverage_gaps: Arr.take(weekends.coverage_gaps, 1) },
					])
					s.expect(text("1 gap in the next 14 days")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member sees the schedules with create, edit and delete locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("on-call", MEMBER, SCHEDULES)
					s.expect(text("Checkout primary")).toExist()
					s.expect(link("New schedule")).toBeAbsent()
					s.expect(button("New schedule")).toBeDisabled()
					s.expect(
						HtmlLocator.role("group", { name: Policy.denialFor("oncall:manage").message }),
					).toExist()
					// The row menu stays, its items disabled with the same reason (hub.grants.test.ts).
					s.expect(button("Actions for Checkout primary")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a custom role holding only Manage on-call schedules can create and change schedules", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("on-call", ONCALL_ONLY, SCHEDULES)
					s.expect(link("New schedule")).toExist()
					s.expect(
						HtmlLocator.role("group", { name: Policy.denialFor("oncall:manage").message }),
					).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the inbox opens with who is on call on each schedule", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("inbox", MEMBER, SCHEDULES)
					s.expect(region("On call now")).toExist()
					s.expect(text("Sofia Alvarez")).toExist()
					s.expect(text("Priya Raman")).toExist()
					// The handoff reads on the schedule's clock, so the strip names the zone.
					s.expect(text(/^until .+ Europe\/Berlin$/u)).toExist()
					const none = yield* onTab("inbox", MEMBER, [])
					none.expect(region("On call now")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the clock reads the schedules again once a shown shift has handed off, not before", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn("on-call", ENGINEER, SCHEDULES))
					s.send(Msg.TickedClock({ nowMs: ONCALL_NOW + 60_000 })).expectNone()
					s.send(Msg.TickedClock({ nowMs: ONCALL_NOW + 4 * HOUR })).expectExact(
						RefreshHubReads.make({ section: "schedules" }),
					)
					s.resolve(RefreshHubReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed refresh keeps the strip, and the clock still reads the schedules again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn("inbox", ENGINEER, SCHEDULES))
					s.send(Msg.TickedClock({ nowMs: ONCALL_NOW + 4 * HOUR })).expectExact(RefreshHubReads)
					s.resolve(RefreshHubReads, Component.noop)
					// Not on every tick while it keeps failing: the next try waits the five-minute max age.
					s.send(Msg.TickedClock({ nowMs: ONCALL_NOW + 4 * HOUR + 30_000 })).expectNone()
					s.send(Msg.TickedClock({ nowMs: ONCALL_NOW + 8 * HOUR })).expectExact(RefreshHubReads)
					s.resolve(RefreshHubReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org with schedules but no rules sees who is on call above the empty inbox", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						...answersOn("inbox", ENGINEER, SCHEDULES),
						destinations: [],
						rules: [],
						incidents: [],
					})
					s.expect(region("On call now")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chain's summary names the people and schedules it pages", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("routing", ENGINEER, SCHEDULES)
					s.expect(
						text(
							"Slack #alerts-api, then whoever is on call on Checkout primary and Dana Kim after 5m, then Ben Brook after 15m; repeats once",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the delete confirm is named for its schedule, a long unbroken name in full", async () => {
		const name = `checkout-primary-${Str.repeat(120)("x")}`
		await expect(
			run(
				Effect.gen(function* () {
					const asked = yield* story(
						answersOn(
							"on-call",
							ENGINEER,
							Arr.map(SCHEDULES, (schedule) =>
								schedule.id === SCHEDULE_1 ? { ...schedule, name } : schedule,
							),
						),
					)
					asked.send(Msg.PickedRowAction({ menuId: scheduleMenuId(SCHEDULE_1), value: "delete" }))
					expect(asked.model.confirmDeleteScheduleId).toBe(SCHEDULE_1)
					const s = yield* given({
						...answersOn(
							"on-call",
							ENGINEER,
							Arr.map(SCHEDULES, (schedule) =>
								schedule.id === SCHEDULE_1 ? { ...schedule, name } : schedule,
							),
						),
						model: { nowMs: ONCALL_NOW, confirmDeleteScheduleId: SCHEDULE_1 },
					})
					s.expect(HtmlLocator.role("alertdialog", { name: `Delete ${name}?` })).toExist()
					s.expect(
						inside(
							HtmlLocator.role("alertdialog"),
							HtmlLocator.role("heading", { name: `Delete ${name}?` }),
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused delete names the chains that still page the schedule", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn("on-call", ENGINEER, SCHEDULES))
					s.send(Msg.PickedRowAction({ menuId: scheduleMenuId(SCHEDULE_1), value: "delete" }))
					s.send(Msg.ClickedConfirmDeleteSchedule()).expectExact(
						DeleteSchedule.make({ scheduleId: SCHEDULE_1 }),
					)
					s.resolve(
						DeleteSchedule,
						Msg.FailedDeleteSchedule({
							scheduleId: SCHEDULE_1,
							failure: {
								_tag: "@maple/http/errors/OnCallScheduleInUseError",
								type: "conflict_error",
								code: SCHEDULE_IN_USE_CODE,
								title: "Schedule is in use",
								message: "An escalation chain pages this schedule.",
								retryable: false,
								recovery: "fix_request",
							},
						}),
					)
					expect(s.model.deleteScheduleError).toBe(
						"Still paged by Checkout on-call. Remove it from those chains first.",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("before the schedules load, a chain says it pages the on-call rather than a deleted schedule", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onTab("routing", ENGINEER, null)
					s.expect(text(/then the on-call and Dana Kim after 5m/u)).toExist()
					s.expect(text(/a deleted schedule/u)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("members are read only by the tabs that name people", async () => {
		const enabled = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
			Arr.some(s.queryInfo, (info) => info.name === "members" && info.args !== undefined)
		await expect(
			run(
				Effect.gen(function* () {
					expect(enabled(yield* onTab("rules", ENGINEER, SCHEDULES))).toBe(false)
					expect(enabled(yield* onTab("on-call", ENGINEER, SCHEDULES))).toBe(true)
					expect(enabled(yield* onTab("routing", ENGINEER, SCHEDULES))).toBe(true)
					expect(enabled(yield* onTab("inbox", ENGINEER, SCHEDULES))).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})
})
