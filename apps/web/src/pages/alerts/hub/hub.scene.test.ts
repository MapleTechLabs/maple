// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { AlertIncidentId, AlertRuleId } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2AlertIncident } from "@maple/domain/http/v2"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { DateTime, Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { incidentRow, NOW, ruleId, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { HubMessage as Msg } from "./messages"
import { button, given, heading, link, run, story, text } from "./scene"
import { ENGINEER, LOADED, MEMBER } from "./states"
import { AcknowledgeIncident, ToggleRule, TrackAcknowledged } from "./writes"

const RULE_2 = Schema.decodeSync(AlertRuleId)(ruleId(2))
const INCIDENT = Schema.decodeSync(AlertIncidentId)(incidentRow().id)

/** The synced rows of the Foldkit tests: rule 2 firing, rule 4 off, one destination. */
const ROWS = {
	...LOADED,
	rules: [ruleRow(1), ruleRow(2, { name: "Payment p95 latency" }), ruleRow(4, { enabled: false })],
	states: [stateRow(1), stateRow(2, { last_status: "breached", last_value: 1840 })],
	incidents: [incidentRow({ rule_name: "Payment p95 latency" })],
}

const BOOM = toLoadFailure(new globalThis.Error("boom"))

const nav = (url: string) => Navigate.make({ url, isReplace: false })

describe("alerts hub", () => {
	it("the inbox leads with what is firing and links the incident", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ROWS)
					s.expect(text("1 firing")).toExist()
					s.expect(link("P95 latency 1.84s")).toHaveAttribute(
						"href",
						"/alerts/incidents/0199a003-0000-7000-8000-000000000001",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each section reads only what it shows: the overview everywhere, its own list while open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const enabled = (s: {
						readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }>
					}) =>
						Arr.map(
							Arr.filter(s.queryInfo, (info) => info.args !== undefined),
							(info) => info.name,
						)
					const inbox = yield* given(ROWS)
					expect(enabled(inbox)).toEqual(
						expect.arrayContaining(["deliveries", "grants", "schedules", "members"]),
					)
					expect(enabled(inbox)).not.toContain("routingDeliveries")
					expect(enabled(inbox)).not.toContain("monitors")
					const routing = yield* given({ ...ROWS, at: { tab: "routing" } })
					expect(enabled(routing)).toEqual(expect.arrayContaining(["routingDeliveries", "chains"]))
					const uptime = yield* given({ ...ROWS, at: { tab: "uptime" } })
					expect(enabled(uptime)).toEqual(expect.arrayContaining(["monitors", "namespaces"]))
					expect(enabled(uptime)).not.toContain("members")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each section's own path opens it, titled by it", async () => {
		const sections = [
			["rules", "Rules"],
			["uptime", "Uptime"],
			["slos", "SLOs"],
			["silences", "Silences"],
			["maintenance", "Maintenance"],
			["on-call", "On-call"],
			["routing", "Routing"],
		] as const
		await expect(
			run(
				Effect.gen(function* () {
					for (const [tab, label] of sections) {
						const s = yield* given({ ...ROWS, at: { tab } })
						s.expect(heading(label)).toExist()
					}
					const inbox = yield* given(ROWS)
					inbox.expect(heading("Inbox")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each section's header has one primary action: its own, and New rule only on the Inbox and Rules", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					for (const tab of ["inbox", "rules"] as const) {
						const s = yield* given({ ...ROWS, at: { tab } })
						s.expect(link("New rule")).toHaveAttribute("href", "/alerts/create")
						s.expect(button("More rule types")).toExist()
					}
					for (const tab of [
						"uptime",
						"slos",
						"silences",
						"maintenance",
						"on-call",
						"routing",
					] as const) {
						const s = yield* given({ ...ROWS, at: { tab } })
						s.expect(link("New rule")).toBeAbsent()
						s.expect(button("More rule types")).toBeAbsent()
					}
					const silences = yield* given({ ...ROWS, at: { tab: "silences" } })
					silences.expect(button("New silence")).toExist()
					const routing = yield* given({ ...ROWS, at: { tab: "routing" } })
					routing.expect(button("Add destination")).toExist()
					// A viewer who can't create a section's thing sees its header action locked, with who can.
					const member = yield* given({ ...ROWS, at: { tab: "silences" }, grants: MEMBER })
					member.expect(button("New silence")).toBeDisabled()
					member
						.expect(
							HtmlLocator.role("group", { name: Policy.denialFor("alerts:manage").message }),
						)
						.toExist()
					member.expect(link("New rule")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org without rules gets the create actions from the empty state alone, on the Inbox and on Rules", async () => {
		const firstRun = { ...ROWS, rules: [], states: [], incidents: [], destinations: [] }
		await expect(
			run(
				Effect.gen(function* () {
					for (const tab of ["inbox", "rules"] as const) {
						const s = yield* given({ ...firstRun, at: { tab } })
						s.expect(link("Start from scratch")).toExist()
						s.expect(button("Add destination")).toExist()
						s.expect(link("New rule")).toBeAbsent()
						s.expect(button("More rule types")).toBeAbsent()
						// A member's empty state offers nothing to create, so the header keeps its action, locked.
						const member = yield* given({ ...firstRun, at: { tab }, grants: MEMBER })
						member.expect(link("Start from scratch")).toBeAbsent()
						member.expect(button("New rule")).toBeDisabled()
					}
					// Still loading: nothing says the org is empty yet.
					const loading = yield* given({})
					loading.expect(button("New rule")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the inbox acknowledges a firing incident and moves it out of the firing count", async () => {
		const acknowledgedRow = incidentRow({
			rule_name: "Payment p95 latency",
			acknowledged_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
			acknowledged_by_name: "Dana Kim",
			acknowledged_via: "slack",
			first_acknowledged_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
		})
		const answered = Schema.decodeSync(V2AlertIncident)({
			id: encodePublicId(PublicIdPrefixes.alertIncident, incidentRow().id),
			object: "alert_incident",
			rule_id: encodePublicId(PublicIdPrefixes.alertRule, ruleId(2)),
			rule_name: "Payment p95 latency",
			group_key: null,
			signal_type: "p95_latency",
			severity: "critical",
			peak_severity: null,
			status: "open",
			comparator: "gt",
			threshold: 1500,
			threshold_upper: null,
			first_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
			last_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
			resolved_at: null,
			last_observed_value: 1840,
			last_sample_count: 10,
			dedupe_key: "d",
			last_delivered_event_type: null,
			last_notified_at: null,
			hold_reason: null,
			held_since: null,
			acknowledged_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
			acknowledged_by: { user_id: null, name: "Dana Kim" },
			acknowledged_via: "web",
			first_acknowledged_at: null,
			error_issue_id: null,
			escalation: null,
			silence_id: null,
			silenced_at: null,
		})
		await expect(
			run(
				Effect.gen(function* () {
					const synced = yield* given({ ...ROWS, incidents: [acknowledgedRow] })
					synced.expect(text("0 firing")).toExist()
					synced.expect(text(/1 acknowledged/)).toExist()
					// Opened 110 minutes ago, acknowledged a minute ago.
					synced.expect(text(/^Acknowledged by Dana Kim, 1h 49m after it opened ·/)).toExist()
					synced.expect(button("Unacknowledge P95 latency 1.84s")).toExist()

					const s = yield* given(ROWS)
					s.click(button("Acknowledge P95 latency 1.84s")).expectExact(
						AcknowledgeIncident.make({ incidentId: INCIDENT, acknowledged: true }),
					)
					s.expect(text(/1 acknowledged/)).toBeAbsent()
					// Success lays the answer over the synced row, so the row moves before the sync catches up,
					// and only an acknowledgement that landed is the product event.
					s.resolve(
						AcknowledgeIncident,
						Msg.SucceededAcknowledge({
							incidentId: INCIDENT,
							acknowledged: true,
							incident: answered,
						}),
					).expectExact(TrackAcknowledged)
					s.resolve(TrackAcknowledged, Component.noop)
					s.expect(text(/1 acknowledged/)).toExist()
					s.expect(text(/^Acknowledged by Dana Kim ·/)).toExist()

					// A second click while one is in flight sends nothing more; a failure toasts.
					const twice = yield* story(ROWS)
					twice.send(Msg.ClickedAcknowledgeIncident({ incidentId: INCIDENT, acknowledged: true }))
					twice.keepPending(AcknowledgeIncident)
					twice.send(Msg.ClickedAcknowledgeIncident({ incidentId: INCIDENT, acknowledged: true }))
					twice.expectExact(AcknowledgeIncident)
					twice
						.resolve(
							AcknowledgeIncident,
							Msg.FailedAcknowledge({
								incidentId: INCIDENT,
								acknowledged: true,
								failure: BOOM,
							}),
						)
						.expectExact(
							ShowToast.make({
								type: "error",
								title: "Couldn't acknowledge the incident",
								description: BOOM.message,
							}),
						)
					expect(twice.model.acknowledgingIncidentIds).toEqual([])
					twice.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a live sync that stops before its first answer shows the failure with a retry, not a skeleton", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: ENGINEER, isSyncFailed: true })
					s.expect(text("Couldn't load alerts")).toExist()
					s.click(button("Try again")).expectExact(ReconnectOrgCollections)
					s.resolve(ReconnectOrgCollections, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org with no rules gets the two-step empty state", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...ROWS, rules: [], destinations: [] })
					s.expect(text("Two steps to your first alert")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org with only uptime monitors gets the empty state once their incidents are resolved", async () => {
		const withIncident = (status: "open" | "resolved") =>
			given({
				...ROWS,
				rules: [],
				destinations: [],
				incidents: [
					incidentRow({
						signal_type: "uptime",
						rule_name: "Checkout health",
						status,
						resolved_at: status === "open" ? null : "2026-10-01T11:59:00.000Z",
					}),
				],
			})
		await expect(
			run(
				Effect.gen(function* () {
					const resolved = yield* withIncident("resolved")
					resolved.expect(text("Two steps to your first alert")).toExist()
					const open = yield* withIncident("open")
					open.expect(text("Two steps to your first alert")).toBeAbsent()
					open.expect(text("Checkout health")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a status chip writes its bucket to the URL, and pressing it again clears it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...ROWS, at: { tab: "rules" } })
					s.click(button(/^Firing/)).expectExact(nav("/alerts/rules?status=firing"))
					s.resolve(Navigate, Component.noop)
					const pressed = yield* given({ ...ROWS, at: { tab: "rules", status: "firing" } })
					pressed.click(button(/^Firing/)).expectExact(nav("/alerts/rules"))
					pressed.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("disabling a rule sends one PATCH at a time and a failed write says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...ROWS, at: { tab: "rules" } })
					s.send(Msg.ClickedToggleRule({ ruleId: RULE_2, isEnabled: false })).expectExact(
						ToggleRule.make({ ruleId: RULE_2, isEnabled: false }),
					)
					s.keepPending(ToggleRule)
					s.send(Msg.ClickedToggleRule({ ruleId: RULE_2, isEnabled: false })).expectExact(
						ToggleRule,
					)
					s.resolve(ToggleRule, Msg.CompletedToggleRule({ isFailed: true }))
					expect(s.model.hasToggleFailed).toBe(true)
					const failed = yield* given({
						...ROWS,
						at: { tab: "rules" },
						model: { hasToggleFailed: true },
					})
					failed.expect(text("Couldn't update the rule. Try again.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
