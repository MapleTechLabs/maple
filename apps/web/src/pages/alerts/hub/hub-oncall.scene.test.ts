import { OnCallScheduleId } from "@maple/domain/http"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"

import { Array as Arr, Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { chainDestinations } from "../model/shared/escalation-test-fixtures"
import { SCHEDULE_IN_USE_CODE } from "../model/shared/oncall-schedules"
import {
	mixedTargetChain,
	ONCALL_NOW,
	oncallMembers,
	populatedSchedules,
	scheduleUuid,
} from "../model/shared/oncall-test-fixtures"
import { incidentRow, ruleRow } from "../../../kit/alert-test-rows"
import type { AlertsTab } from "../../../route/search"
import { RefreshHubReads } from "../../../queries/alerts-hub"
import { scheduleMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, given, link, run, story, text } from "./scene"
import { ENGINEER, LOADED, MEMBER } from "./states"
import { DeleteSchedule } from "./writes"

/** A custom role that holds Manage on-call schedules and nothing else. */
const ONCALL_ONLY = Policy.grantsOf(["org:custom"], ["oncall:manage"])
const SCHEDULES = populatedSchedules(ONCALL_NOW)
const HOUR = 3_600_000
const SCHEDULE_1 = Schema.decodeSync(OnCallScheduleId)(scheduleUuid(1))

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

it("alerts hub, on-call schedules", async () => {
	// a member sees the schedules with create, edit and delete locked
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

	// a custom role holding only Manage on-call schedules can create and change schedules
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

	// the clock reads the schedules again once a shown shift has handed off, not before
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

	// a refused delete names the chains that still page the schedule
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

	// members are read only by the tabs that name people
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

it("Routing always leads to On-call: to set it up for who can, else to the schedules", async () => {
	const setUp = link("Set up on-call")
	await expect(
		run(
			Effect.gen(function* () {
				const first = yield* onTab("routing", ENGINEER, [])
				first.expect(setUp).toExist()
				const scheduled = yield* onTab("routing", ENGINEER, SCHEDULES)
				scheduled.expect(setUp).toBeAbsent()
				scheduled.expect(link("View on-call schedules")).toHaveAttribute("href", "/alerts/on-call")
				// A failed read hides no schedules: the page says what went wrong.
				const failed = yield* given({
					...answersOn("routing", ENGINEER, []),
					schedules: { failed: "Unavailable" },
				})
				failed.expect(link("View on-call schedules")).toExist()
				const member = yield* onTab("routing", MEMBER, [])
				member.expect(setUp).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})
