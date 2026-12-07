// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { destinationRow, incidentRow, ORG, ruleRow, stateRow } from "../../../model/kit/alert-test-rows"
import { ReconnectOrgCollections } from "../../../app-requests"
import { HubMessage as Msg } from "./messages"
import { button, given, run, story, text } from "./scene"
import { ENGINEER } from "./states"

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

					// A second Unavailable from incidents does not re-trigger ReconnectOrgCollections.
					s.loaded("incidents", { _tag: "Unavailable" })
					s.expectNone()
					s.keepPending("rulesSnapshot")
					s.keepPending("incidentsSnapshot")
					s.keepPending("destinationsSnapshot")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("renders Inbox from HTTP snapshots with the degraded banner instead of SyncUnavailable", async () => {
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

					// Clicking "Sync again" reconnects live collections while keeping the snapshot on screen.
					s.click(button("Sync again")).expectExact(ReconnectOrgCollections)
					s.resolve(ReconnectOrgCollections, Component.noop)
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

	it("Try again after a failed snapshot resets isSnapshotRequested and bumps syncAttempt", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ grants: ENGINEER, isSyncFailed: true })
					expect(s.model.isSnapshotRequested).toBe(true)
					expect(s.model.syncAttempt).toBe(0)
					s.send(Msg.ClickedRetryLoad()).expectExact(ReconnectOrgCollections)
					s.resolve(ReconnectOrgCollections, Component.noop)
					expect(s.model.isSnapshotRequested).toBe(false)
					expect(s.model.syncAttempt).toBe(1)
				}),
			),
		).resolves.toBeUndefined()
	})
})
