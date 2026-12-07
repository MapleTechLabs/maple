// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertDestinationId, AlertIncidentId, AlertRuleId } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	destinationRow,
	incidentRow,
	ORG,
	ruleId,
	ruleRow,
	stateRow,
} from "../../../model/kit/alert-test-rows"
import { ReconnectOrgCollections } from "../../../app-requests"
import {
	AlertDestinationsSnapshotTag,
	AlertIncidentsSnapshotTag,
	AlertRulesSnapshotTag,
	RefreshAlertsSnapshots,
} from "../../../queries/alerts-snapshot"
import {
	CreateDestination as DialogCreateDestination,
	UpdateDestination as DialogUpdateDestination,
} from "../../../kit/destination-dialog/messages"
import { HubMessage as Msg } from "./messages"
import { button, given, run, story, text } from "./scene"
import { ENGINEER } from "./states"
import {
	AcknowledgeIncident,
	DeleteDestination,
	TestDestination,
	ToggleRule,
	UpdateDestination,
} from "./writes"

const SNAPSHOT_RULES = [ruleRow(1), ruleRow(2, { name: "Payment p95 latency" })]
const SNAPSHOT_STATES = [stateRow(1), stateRow(2, { last_status: "breached", last_value: 1840 })]
const SNAPSHOT_INCIDENTS = [incidentRow({ rule_name: "Payment p95 latency" })]
const SNAPSHOT_DESTINATIONS = [destinationRow({ name: "PagerDuty Primary" })]

const snapshotArgs = (
	s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> },
	name: string,
) => Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

describe("alerts hub plain-HTTP /v2 fallback when live sync is down", () => {
	it("requests /v2 snapshots and reconnects once live rules or incidents report Unavailable", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ grants: ENGINEER })
					expect(snapshotArgs(s, "rulesSnapshot")).toBeUndefined()
					expect(snapshotArgs(s, "incidentsSnapshot")).toBeUndefined()
					expect(snapshotArgs(s, "destinationsSnapshot")).toBeUndefined()

					s.loaded("rules", { _tag: "Unavailable" })
					s.expectExact(ReconnectOrgCollections).resolve(ReconnectOrgCollections, Component.noop)

					expect(s.model.isSnapshotRequested).toBe(true)
					expect(snapshotArgs(s, "rulesSnapshot")).toEqual({ orgId: ORG, attempt: 0 })
					expect(snapshotArgs(s, "incidentsSnapshot")).toEqual({ orgId: ORG, attempt: 0 })
					expect(snapshotArgs(s, "destinationsSnapshot")).toEqual({ orgId: ORG, attempt: 0 })

					// A second Unavailable from incidents or destinations does not re-trigger ReconnectOrgCollections.
					s.loaded("incidents", { _tag: "Unavailable" })
					s.expectNone()
					s.loaded("destinations", { _tag: "Unavailable" })
					s.expectNone()
					expect(s.model.isDestinationsSnapshotRequested).toBe(true)
					s.keepPending("rulesSnapshot")
					s.keepPending("incidentsSnapshot")
					s.keepPending("destinationsSnapshot")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("handles destination-only sync failures independently while rules and incidents stay live", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						grants: ENGINEER,
						at: { tab: "routing" },
						rules: SNAPSHOT_RULES,
						incidents: SNAPSHOT_INCIDENTS,
					})
					expect(snapshotArgs(s, "rulesSnapshot")).toBeUndefined()
					expect(snapshotArgs(s, "incidentsSnapshot")).toBeUndefined()
					expect(snapshotArgs(s, "destinationsSnapshot")).toBeUndefined()

					s.loaded("destinations", { _tag: "Unavailable" })
					s.expectExact(ReconnectOrgCollections).resolve(ReconnectOrgCollections, Component.noop)

					expect(s.model.isSnapshotRequested).toBe(false)
					expect(s.model.isDestinationsSnapshotRequested).toBe(true)
					expect(snapshotArgs(s, "rulesSnapshot")).toBeUndefined()
					expect(snapshotArgs(s, "incidentsSnapshot")).toBeUndefined()
					expect(snapshotArgs(s, "destinationsSnapshot")).toEqual({ orgId: ORG, attempt: 0 })
					s.keepPending("destinationsSnapshot")

					const degraded = yield* given({
						grants: ENGINEER,
						at: { tab: "routing" },
						rules: SNAPSHOT_RULES,
						incidents: SNAPSHOT_INCIDENTS,
						isDestinationsSyncFailed: true,
						destinationsSnapshot: { ok: SNAPSHOT_DESTINATIONS },
					})
					degraded
						.expect(text(/Live sync is unavailable, so this list is a snapshot loaded over HTTP/))
						.toExist()
					degraded.expect(text("PagerDuty Primary")).toExist()
					degraded.loaded("destinations", { _tag: "Rows", rows: SNAPSHOT_DESTINATIONS })
					degraded.expect(text(/Live sync is unavailable/)).toBeAbsent()

					const failed = yield* given({
						grants: ENGINEER,
						at: { tab: "routing" },
						rules: SNAPSHOT_RULES,
						incidents: SNAPSHOT_INCIDENTS,
						isDestinationsSyncFailed: true,
					})
					failed.expect(text("Couldn't load destinations")).toExist()
					failed.click(button("Try again")).expectExact(ReconnectOrgCollections)
					failed.resolve(ReconnectOrgCollections, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("renders Inbox from HTTP snapshots with the degraded banner and refreshes snapshots on Sync again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						grants: ENGINEER,
						isSyncFailed: true,
						rulesSnapshot: { ok: { rules: SNAPSHOT_RULES, states: SNAPSHOT_STATES } },
						incidentsSnapshot: { ok: SNAPSHOT_INCIDENTS },
						destinationsSnapshot: { ok: SNAPSHOT_DESTINATIONS },
					})
					s.expect(text("Couldn't load alerts")).toBeAbsent()
					s.expect(
						text(/Live sync is unavailable, so this list is a snapshot loaded over HTTP/),
					).toExist()
					s.expect(text("1 firing")).toExist()
					s.expect(text("Payment p95 latency")).toExist()

					// Clicking "Sync again" reconnects live collections AND refreshes the HTTP snapshots
					// in place while keeping the current snapshot on screen.
					s.click(button("Sync again")).expectExact(ReconnectOrgCollections, RefreshAlertsSnapshots)
					s.resolve(ReconnectOrgCollections, Component.noop)
					s.resolve(RefreshAlertsSnapshots, Component.noop)
					s.expect(text("Payment p95 latency")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("renders Rules from HTTP snapshots with the degraded banner and clears it when live sync recovers", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						grants: ENGINEER,
						at: { tab: "rules" },
						isSyncFailed: true,
						rulesSnapshot: { ok: { rules: SNAPSHOT_RULES, states: SNAPSHOT_STATES } },
						incidentsSnapshot: { ok: SNAPSHOT_INCIDENTS },
						destinationsSnapshot: { ok: SNAPSHOT_DESTINATIONS },
					})
					s.expect(
						text(/Live sync is unavailable, so this list is a snapshot loaded over HTTP/),
					).toExist()
					s.expect(text("Payment p95 latency")).toExist()

					// Live rows recover: banner disappears and live data takes over.
					s.loaded("rules", { _tag: "Rows", rows: SNAPSHOT_RULES })
					s.loaded("incidents", { _tag: "Rows", rows: SNAPSHOT_INCIDENTS })
					s.expect(text(/Live sync is unavailable/)).toBeAbsent()
					s.expect(text("Payment p95 latency")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("clears snapshot flags and bumps syncAttempt on live recovery so a later outage fetches fresh snapshots", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						grants: ENGINEER,
						isSyncFailed: true,
						rulesSnapshot: { ok: { rules: SNAPSHOT_RULES, states: SNAPSHOT_STATES } },
						incidentsSnapshot: { ok: SNAPSHOT_INCIDENTS },
						destinationsSnapshot: { ok: SNAPSHOT_DESTINATIONS },
					})
					expect(s.model.isSnapshotRequested).toBe(true)
					expect(s.model.isDestinationsSnapshotRequested).toBe(true)
					expect(s.model.syncAttempt).toBe(0)

					// Only rules recovered so far: overview snapshot stays active until incidents also recover.
					s.loaded("rules", { _tag: "Rows", rows: SNAPSHOT_RULES })
					expect(s.model.isSnapshotRequested).toBe(true)

					// Incidents recover too: overview snapshot retires and syncAttempt increments.
					s.loaded("incidents", { _tag: "Rows", rows: SNAPSHOT_INCIDENTS })
					expect(s.model.isSnapshotRequested).toBe(false)
					expect(s.model.syncAttempt).toBe(1)

					// Destinations recover: destinations snapshot retires too without touching overview attempt.
					s.loaded("destinations", { _tag: "Rows", rows: SNAPSHOT_DESTINATIONS })
					expect(s.model.isDestinationsSnapshotRequested).toBe(false)
					expect(s.model.destinationsSyncAttempt).toBe(1)

					// A subsequent outage reconnects and requests fresh snapshots at attempt 1.
					s.loaded("rules", { _tag: "Unavailable" })
					s.expectExact(ReconnectOrgCollections).resolve(ReconnectOrgCollections, Component.noop)
					expect(s.model.isSnapshotRequested).toBe(true)
					expect(snapshotArgs(s, "rulesSnapshot")).toEqual({ orgId: ORG, attempt: 1 })
					expect(snapshotArgs(s, "destinationsSnapshot")).toEqual({ orgId: ORG, attempt: 1 })
					s.keepPending("rulesSnapshot")
					s.keepPending("incidentsSnapshot")
					s.keepPending("destinationsSnapshot")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("prefers real live rule states over synthetic snapshot states when alert_rule_states synced", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const skippedRule = ruleRow(3, { name: "Quiet checkout rule", minimum_sample_count: 10 })
					const syntheticStates = [stateRow(3, { last_status: null, last_sample_count: null })]
					const realLiveStates = [
						stateRow(3, {
							last_status: "skipped",
							last_value: null,
							last_sample_count: 2,
							consecutive_healthy: 0,
						}),
					]
					const s = yield* given({
						grants: ENGINEER,
						at: { tab: "rules" },
						isSyncFailed: true,
						states: realLiveStates,
						rulesSnapshot: { ok: { rules: [skippedRule], states: syntheticStates } },
						incidentsSnapshot: { ok: [] },
						destinationsSnapshot: { ok: SNAPSHOT_DESTINATIONS },
					})
					s.expect(text("Quiet checkout rule")).toExist()
					s.expect(text("Too few samples to check")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("renders Routing destinations from HTTP snapshots with the degraded banner, or shows error if both fail", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const degraded = yield* given({
						grants: ENGINEER,
						at: { tab: "routing" },
						isSyncFailed: true,
						rulesSnapshot: { ok: { rules: SNAPSHOT_RULES, states: SNAPSHOT_STATES } },
						incidentsSnapshot: { ok: SNAPSHOT_INCIDENTS },
						destinationsSnapshot: { ok: SNAPSHOT_DESTINATIONS },
					})
					degraded
						.expect(text(/Live sync is unavailable, so this list is a snapshot loaded over HTTP/))
						.toExist()
					degraded.expect(text("PagerDuty Primary")).toExist()

					const failed = yield* given({
						grants: ENGINEER,
						at: { tab: "routing" },
						isSyncFailed: true,
					})
					failed.expect(text("Couldn't load destinations")).toExist()
					failed.click(button("Try again")).expectExact(ReconnectOrgCollections)
					failed.resolve(ReconnectOrgCollections, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Try again after a failed snapshot resets snapshot flags and bumps syncAttempt", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ grants: ENGINEER, isSyncFailed: true })
					expect(s.model.isSnapshotRequested).toBe(true)
					expect(s.model.isDestinationsSnapshotRequested).toBe(true)
					expect(s.model.syncAttempt).toBe(0)
					s.send(Msg.ClickedRetryLoad()).expectExact(ReconnectOrgCollections)
					s.resolve(ReconnectOrgCollections, Component.noop)
					expect(s.model.isSnapshotRequested).toBe(false)
					expect(s.model.isDestinationsSnapshotRequested).toBe(false)
					expect(s.model.syncAttempt).toBe(1)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("invalidates the corresponding HTTP fallback snapshot tags on rule, incident, and destination writes", () => {
		const rule = Schema.decodeSync(AlertRuleId)(ruleId(1))
		const incident = Schema.decodeSync(AlertIncidentId)(incidentRow().id)
		const destination = Schema.decodeSync(AlertDestinationId)(destinationRow().id)
		const updatePayload = { type: "webhook" as const, enabled: false }
		const createPayload = {
			type: "webhook" as const,
			name: "Ops Webhook",
			url: "https://example.com/hook",
			enabled: true,
		}
		expect(ToggleRule.make({ ruleId: rule, isEnabled: false }).invalidates).toContain(
			AlertRulesSnapshotTag,
		)
		expect(AcknowledgeIncident.make({ incidentId: incident, acknowledged: true }).invalidates).toContain(
			AlertIncidentsSnapshotTag,
		)
		expect(
			UpdateDestination.make({ destinationId: destination, payload: updatePayload }).invalidates,
		).toContain(AlertDestinationsSnapshotTag)
		expect(TestDestination.make({ destinationId: destination }).invalidates).toContain(
			AlertDestinationsSnapshotTag,
		)
		expect(DeleteDestination.make({ destinationId: destination }).invalidates).toContain(
			AlertDestinationsSnapshotTag,
		)
		expect(DialogCreateDestination.make({ payload: createPayload }).invalidates).toContain(
			AlertDestinationsSnapshotTag,
		)
		expect(
			DialogUpdateDestination.make({ id: destination, payload: updatePayload }).invalidates,
		).toContain(AlertDestinationsSnapshotTag)
		expect(RefreshAlertsSnapshots.make({}).invalidates).toEqual([
			AlertRulesSnapshotTag,
			AlertIncidentsSnapshotTag,
			AlertDestinationsSnapshotTag,
		])
	})
})
