import { AlertIncidentId } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2AlertIncident } from "@maple/domain/http/v2"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Component } from "effect/ui"

import { DateTime, Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { incidentRow, NOW, ruleId, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { ShowToast } from "../../../app-requests"
import { ruleMenuId } from "./def"
import { createQueryDraft } from "@maple/query-client/query-builder"
import { HubMessage as Msg } from "./messages"
import { button, given, heading, link, run, story, text } from "./scene"
import { LOADED, MAPLE_AI, MEMBER, ROUTING } from "./states"
import { RefreshHubReads } from "../../../queries/alerts-hub"
import { AcknowledgeIncident, ToggleRule, TrackAcknowledged } from "./writes"

const INCIDENT = Schema.decodeSync(AlertIncidentId)(incidentRow().id)

/** The synced rows of the Foldkit tests: rule 2 firing, rule 4 off, one destination. */
const ROWS = {
	...LOADED,
	rules: [ruleRow(1), ruleRow(2, { name: "Payment p95 latency" }), ruleRow(4, { enabled: false })],
	states: [stateRow(1), stateRow(2, { last_status: "breached", last_value: 1840 })],
	incidents: [incidentRow({ rule_name: "Payment p95 latency" })],
}

const BOOM = toLoadFailure(new globalThis.Error("boom"))

describe("alerts hub", () => {
	it("keeps the timeline for an org whose only history is a resolved anomaly", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const page = yield* given({
						...LOADED,
						rules: [],
						states: [],
						incidents: [
							incidentRow({
								rule_name: "Anomalies",
								signal_type: "anomaly",
								status: "resolved",
								resolved_at: incidentRow().last_triggered_at,
							}),
						],
					})
					page.expect(text("Last 24 hours")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("groups shared AI routes and counts a disabled destination only once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const separate = yield* given(MAPLE_AI)
					separate.expect(text("Slack #alerts-api")).toExist()
					separate.expect(text("Critical")).toExist()
					separate.expect(text("Warnings")).toExist()
					separate.expect(text("Critical & warning alerts")).toBeAbsent()

					const settings = MAPLE_AI.smartAlertsSettings.ok
					const ids = [...settings.page_destination_ids, ...settings.warning_destination_ids]
					const shared = yield* given({
						...MAPLE_AI,
						destinations: Arr.map(MAPLE_AI.destinations, (d) => ({
							...d,
							enabled: d.id === ids[0],
						})),
						smartAlertsSettings: {
							ok: { ...settings, page_destination_ids: ids, warning_destination_ids: ids },
						},
						smartAlertsStatus: { ok: { ...MAPLE_AI.smartAlertsStatus.ok, status: "stalled" } },
					})
					shared.expect(text("Stalled")).toExist()
					shared.expect(text("4 spikes filtered")).toExist()
					shared.expect(text("Critical & warning alerts")).toExist()
					shared.expect(text("Slack #alerts-api")).toHaveCount(1)
					shared.expect(text("1 destination disabled")).toExist()
					shared.expect(link("Decision log & settings")).toHaveAttribute("href", "/alerts/smart")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("shows a rule's last value in the rule's unit only when it was checked since the rule's last edit", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const at = (updatedAt: string, tab: "inbox" | "rules") =>
						given({
							...LOADED,
							at: { tab },
							incidents: [],
							rules: [
								ruleRow(1, {
									signal_type: "builder_query",
									threshold: 0.5,
									query_builder_draft_json: {
										...createQueryDraft(0),
										dataSource: "traces",
										aggregation: "error_rate",
									},
									updated_at: updatedAt,
								}),
							],
							states: [
								stateRow(1, {
									last_value: 0.25,
									last_evaluated_at: "2026-10-01T11:59:00.000Z",
								}),
							],
						})
					for (const tab of ["inbox", "rules"] as const) {
						const checked = yield* at("2026-10-01T11:00:00.000Z", tab)
						checked.expect(text(/^25\.0%/)).toExist()
						const edited = yield* at("2026-10-01T11:59:30.000Z", tab)
						edited.expect(text(/^25\.0%/)).toBeAbsent()
						edited.expect(text(/^0\.25/)).toExist()
					}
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

		// each section's own path opens it, titled by it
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

		// an org without rules gets the create actions from the empty state alone, on the Inbox and on Rules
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

		// an org with no rules gets the two-step empty state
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

	it("a destination is not called never delivered while its history is unread, failed or cut off", () =>
		expect(
			run(
				Effect.gen(function* () {
					const routing = { ...ROUTING, at: { tab: "routing" } } as const
					const loading = yield* given({ ...routing, routingDeliveries: undefined })
					loading.expect(text("never")).toBeAbsent()
					loading.expect(text("No deliveries yet")).toBeAbsent()

					const failed = yield* given({ ...routing, routingDeliveries: { failed: "boom" } })
					failed.expect(text("never")).toBeAbsent()
					failed.expect(text("No deliveries yet")).toBeAbsent()
					failed.expect(text("Couldn't load delivery history")).toExist()
					failed.click(button("Try again"))
					failed.expectExact(RefreshHubReads.make({ section: "deliveries" }))
					failed.resolve(RefreshHubReads, Component.noop)

					const empty = yield* given({ ...routing, routingDeliveries: { ok: [] } })
					empty.expect(text("never")).toExist()
					empty.expect(text("No deliveries yet")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

it("a rule the API would not switch says why", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ ...ROWS, at: { tab: "rules" } })
				s.childEmit(
					Menu,
					ruleMenuId(ruleId(1), "__untagged__"),
					MenuEvents.SelectedItem({ value: "toggle" }),
				)
				s.expectExact(ToggleRule)
				const failure = toLoadFailure(new Error("Its destination was deleted."))
				s.resolve(ToggleRule, Msg.CompletedToggleRule({ failure }))
				s.expect(text(`Couldn't update the rule: ${failure.message}`)).toExist()
			}),
		),
	).resolves.toBeUndefined())
