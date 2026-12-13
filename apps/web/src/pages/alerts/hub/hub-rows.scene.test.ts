// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import {
	AlertDeliveryAuthError,
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	AlertDeliveryTargetMissingError,
	AlertDestinationId,
	AlertRuleId,
} from "@maple/domain/http"
import { publicError } from "@maple/domain/http/v2"
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { destinationRow, incidentRow, NOW, ruleId, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { Navigate, ShowToast } from "../../../app-requests"
import { RefreshHubReads } from "../../../queries/alerts-hub"
import { destinationMenuId, ruleMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, given, heading, link, run, story, text } from "./scene"
import { LOADED } from "./states"
import { DeleteDestination, TestDestination } from "./writes"

const RULE_2 = Schema.decodeSync(AlertRuleId)(ruleId(2))
const DESTINATION = Schema.decodeSync(AlertDestinationId)(destinationRow().id)

const ROWS = {
	...LOADED,
	rules: [ruleRow(1), ruleRow(2, { name: "Payment p95 latency" }), ruleRow(4, { enabled: false })],
	states: [stateRow(1), stateRow(2, { last_status: "breached", last_value: 1840 })],
	incidents: [incidentRow({ rule_name: "Payment p95 latency" })],
	destinations: [destinationRow()],
}

describe("alerts hub rows", () => {
	it("a rule's whole row is one link to the rule, with its actions menu beside it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...ROWS, at: { tab: "rules" } })
					s.expect(link("Payment p95 latency")).toHaveAttribute(
						"href",
						`/alerts/rules/${ruleId(2)}`,
					)
					s.expect(button("Actions for Payment p95 latency")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("untagged rules alone get no group header; with a tagged rule each group is named", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const plain = yield* given({ ...ROWS, at: { tab: "rules" } })
					plain.expect(text("No tag")).toBeAbsent()
					const tagged = yield* given({
						...ROWS,
						at: { tab: "rules" },
						rules: [ruleRow(1), ruleRow(2, { tags_json: ["api"] })],
					})
					tagged.expect(text("No tag")).toExist()
					tagged.expect(text("api")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a quiet Inbox stays calm: no Anomalies toggle without anomalies, MTTR n/a, an ungrouped reading has no group line", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					// Nothing open, and one rule routed nowhere: a blind spot, so the last 24 hours are drawn.
					const s = yield* given({
						...ROWS,
						incidents: [],
						rules: [
							ruleRow(1, { destination_ids_json: [] }),
							ruleRow(2, { name: "Payment p95 latency" }),
						],
					})
					s.expect(heading(/^Nothing firing/)).toExist()
					s.expect(button(/^Anomalies/)).toBeAbsent()
					s.expect(text("0 incidents · MTTR n/a · 0 rules fired")).toExist()
					s.expect(link("Payment p95 latency")).toExist()
					s.expect(text("__total__")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("acknowledged and unacknowledged incidents both offer a button to flip the state", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						...ROWS,
						incidents: [
							incidentRow({ rule_name: "Payment p95 latency" }),
							incidentRow({
								id: "0199a003-0000-7000-8000-000000000002",
								rule_name: "Payment p95 latency",
								group_key: "checkout",
								acknowledged_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000)),
								acknowledged_by_name: "Dana Kim",
								acknowledged_via: "slack",
							}),
						],
					})
					s.expect(button(/^Acknowledge /)).toExist()
					s.expect(button(/^Unacknowledge /)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a destination test toasts the outcome and reads the delivery log again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...ROWS, at: { tab: "routing" } })
					s.send(Msg.ClickedTestDestination({ destinationId: DESTINATION })).expectExact(
						TestDestination.make({ destinationId: DESTINATION }),
					)
					s.resolve(
						TestDestination,
						Msg.CompletedTestDestination({
							destinationId: DESTINATION,
							outcome: { message: "Test notification sent", success: true },
							failure: null,
						}),
					).expectExact(
						ShowToast.make({ type: "success", title: "Test notification sent", description: "" }),
					)
					expect(s.model.testingDestinationIds).toEqual([])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed destination test names the provider's HTTP status when it gave one", async () => {
		const rejected = (error: AlertDeliveryRejectedError) =>
			toLoadFailure(Schema.encodeSync(publicError(AlertDeliveryRejectedError))(error))
		const failed = (error: AlertDeliveryError) =>
			toLoadFailure(Schema.encodeSync(publicError(AlertDeliveryError))(error))
		const authFailed = (error: AlertDeliveryAuthError) =>
			toLoadFailure(Schema.encodeSync(publicError(AlertDeliveryAuthError))(error))
		const targetMissing = (error: AlertDeliveryTargetMissingError) =>
			toLoadFailure(Schema.encodeSync(publicError(AlertDeliveryTargetMissingError))(error))
		const cases: ReadonlyArray<readonly [ReturnType<typeof toLoadFailure>, string]> = [
			[
				rejected(new AlertDeliveryRejectedError({ message: "x", providerStatus: 405 })),
				"The alert provider rejected the request (HTTP 405)",
			],
			[
				failed(new AlertDeliveryError({ message: "x", providerStatus: 502 })),
				"The alert provider failed (HTTP 502)",
			],
			[
				authFailed(new AlertDeliveryAuthError({ message: "x", providerStatus: 401 })),
				"The destination rejected Maple's credentials. Reconnect it in settings. (HTTP 401)",
			],
			[
				targetMissing(new AlertDeliveryTargetMissingError({ message: "x", providerStatus: 404 })),
				"The destination no longer exists or is not reachable. Update it in settings. (HTTP 404)",
			],
			[
				rejected(new AlertDeliveryRejectedError({ message: "x" })),
				"The alert provider rejected the request.",
			],
		]
		await expect(
			run(
				Effect.gen(function* () {
					for (const [failure, description] of cases) {
						const s = yield* story({ ...ROWS, at: { tab: "routing" } })
						s.send(
							Msg.CompletedTestDestination({
								destinationId: DESTINATION,
								outcome: null,
								failure,
							}),
						).expectExact(
							ShowToast.make({
								type: "error",
								title: "Couldn't send test notification",
								description,
							}),
						)
						s.resolve(ShowToast, Component.noop)
					}
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chat destination's routing row names its connector, not a generic Chat", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						...ROWS,
						at: { tab: "routing" },
						destinations: [
							destinationRow({
								type: "chat",
								name: "Eng alerts",
								config_json: {
									summary: "#alerts",
									channelLabel: null,
									chatConnector: "slack",
								},
							}),
						],
						chains: { ok: [] },
					})
					s.expect(text("Slack")).toExist()
					s.expect(text("Chat")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a rule listed under several tags has a menu per tag, and each acts on that rule", async () => {
		const tags = ["team:payments", "tier:p1"]
		expect(new Set(Arr.map(tags, (tag) => ruleMenuId(RULE_2, tag))).size).toBe(2)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						...ROWS,
						at: { tab: "rules" },
						rules: [ruleRow(2, { tags_json: tags })],
					})
					s.send(
						Msg.PickedRowAction({ menuId: ruleMenuId(RULE_2, "tier:p1"), value: "open" }),
					).expectExact(Navigate.make({ url: `/alerts/rules/${ruleId(2)}`, isReplace: false }))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("delete asks first, then sends the DELETE and closes on success", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...ROWS, at: { tab: "routing" }, chains: { ok: [] } })
					s.send(Msg.PickedRowAction({ menuId: destinationMenuId(DESTINATION), value: "delete" }))
					expect(s.model.confirmDeleteId).toBe(DESTINATION)
					s.send(Msg.ClickedConfirmDeleteDestination()).expectExact(
						DeleteDestination.make({ destinationId: DESTINATION }),
					)
					s.resolve(
						DeleteDestination,
						Msg.SucceededDeleteDestination({ destinationId: DESTINATION }),
					).expectExact(
						ShowToast.make({ type: "success", title: "Destination deleted", description: "" }),
					)
					expect(s.model.confirmDeleteId).toBeNull()
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Try again on a failed section reads it again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...ROWS, at: { tab: "slos" }, slos: { failed: "down" } })
					s.click(button("Try again")).expectExact(RefreshHubReads.make({ section: "slos" }))
					s.resolve(RefreshHubReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
