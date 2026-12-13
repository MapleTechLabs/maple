// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Locator } from "effect/ui/testing"
import { DateTime, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { type HubAt, incidentRow, NOW, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { Navigate } from "../../../app-requests"
import { ScrollFocusedIncident } from "./actions"
import { HubMessage as Msg } from "./messages"
import { given, inside, run, story, text } from "./scene"
import { LOADED } from "./states"

const incidentId = (n: number) => `0199a003-0000-7000-8000-00000000000${n}`
const iso = (minutesAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutesAgo * 60_000))

// Inbox order: the critical one, then the warning, then the one held for data.
const CRITICAL = incidentRow({ id: incidentId(1), rule_name: "Payment p95 latency" })
const WARNING = incidentRow({
	id: incidentId(2),
	rule_id: "0199a002-0000-7000-8000-000000000001",
	incident_key: "rule-1:all",
	dedupe_key: "rule-1:all",
	rule_name: "Checkout p95 latency",
	severity: "warning",
})
const HELD = incidentRow({
	id: incidentId(3),
	rule_id: "0199a002-0000-7000-8000-000000000003",
	incident_key: "rule-3:all",
	dedupe_key: "rule-3:all",
	rule_name: "Search p95 latency",
	hold_reason: "no_data",
	held_since: iso(5),
})

const answers = (at: HubAt = {}, incidents = [HELD, WARNING, CRITICAL]) => ({
	...LOADED,
	at,
	rules: [ruleRow(1), ruleRow(2), ruleRow(3)],
	states: [stateRow(1), stateRow(2), stateRow(3)],
	incidents,
})

const LIST_KEYS = "alerts-hub-list-keys:true"
const focusedRow = Locator.attr("data-focused", "true")
const focusedOn = (name: string) => inside(focusedRow, text(name))

describe("alerts inbox keys", () => {
	it("J and K move the focus through the open incidents in the Inbox's order, and Escape clears it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(answers())
					const press = (key: string) => {
						s.subscription(LIST_KEYS, Msg.PressedListKey({ key }))
						if (key !== "Escape") s.resolve(ScrollFocusedIncident, Component.noop)
					}
					s.expect(focusedRow).toBeAbsent()
					press("j")
					s.expect(focusedOn("Payment p95 latency")).toExist()
					press("ArrowDown")
					s.expect(focusedOn("Checkout p95 latency")).toExist()
					press("j")
					press("j")
					s.expect(focusedOn("Search p95 latency")).toExist()
					press("k")
					s.expect(focusedOn("Checkout p95 latency")).toExist()
					press("Escape")
					s.expect(focusedRow).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Enter opens the focused incident", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...answers(), model: { focusedIncidentId: incidentId(2) } })
					s.subscription(LIST_KEYS, Msg.PressedListKey({ key: "Enter" })).expectExact(
						Navigate.make({ url: `/alerts/incidents/${incidentId(2)}`, isReplace: false }),
					)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the focus stays on its incident when a new one lands above it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						...answers({}, [WARNING, CRITICAL]),
						model: { focusedIncidentId: incidentId(2) },
					})
					s.expect(focusedOn("Checkout p95 latency")).toExist()
					s.subscription(LIST_KEYS, Msg.PressedListKey({ key: "k" }))
					s.resolve(ScrollFocusedIncident, Component.noop)
					s.expect(focusedOn("Payment p95 latency")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("another section has no incident rows to step over, and leaving the Inbox drops the focus", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const rules = yield* story(answers({ tab: "rules" }))
					rules.send(Msg.PressedListKey({ key: "j" }))
					expect(rules.model.focusedIncidentId).toBeNull()
					const inbox = yield* story(answers())
					inbox.send(Msg.PressedListKey({ key: "j" }))
					inbox.resolve(ScrollFocusedIncident, Component.noop)
					expect(inbox.model.focusedIncidentId).toBe(incidentId(1))
					inbox.send(Msg.ChangedSection())
					expect(inbox.model.focusedIncidentId).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})
