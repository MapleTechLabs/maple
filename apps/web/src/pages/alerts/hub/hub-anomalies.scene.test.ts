// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertRuleId } from "@maple/domain/http"
import { Component } from "effect/ui"
import { UNTAGGED_KEY } from "@maple/web-data/alerts/tag-grouping"
import type { AlertIncidentRow, AlertRuleRow } from "@maple/web-data/collections/alerts"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	anomalyIncidentRow,
	defaultAnomalyRuleRow,
	scopedAnomalyRuleRow,
} from "../model/shared/anomaly-test-fixtures"
import { type HubAt, incidentRow, ruleId, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { Navigate } from "../../../app-requests"
import { ruleMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, given, link, run, story, text } from "./scene"
import { LOADED } from "./states"
import { ToggleRule } from "./writes"

const OPEN_CHECKOUT = anomalyIncidentRow({
	n: 1,
	ruleN: 8,
	severity: "critical",
	service: "checkout",
	environment: "production",
})
const OPEN_SEARCH = anomalyIncidentRow({
	n: 2,
	ruleN: 7,
	severity: "warning",
	service: "search",
	environment: "production",
})
const RESOLVED_CHECKOUT = anomalyIncidentRow({
	n: 3,
	ruleN: 8,
	severity: "warning",
	service: "checkout",
	environment: "staging",
	status: "resolved",
})

const answers = (
	at: HubAt,
	incidents: ReadonlyArray<AlertIncidentRow> = [
		incidentRow({ rule_name: "Payment p95 latency" }),
		OPEN_CHECKOUT,
		OPEN_SEARCH,
		RESOLVED_CHECKOUT,
	],
	rules: ReadonlyArray<AlertRuleRow> = [
		ruleRow(2, { name: "Payment p95 latency" }),
		defaultAnomalyRuleRow(),
		scopedAnomalyRuleRow(),
	],
) => ({
	...LOADED,
	at,
	rules,
	states: [stateRow(2, { last_status: "breached", last_value: 1840 }), stateRow(7, { last_value: 1 })],
	incidents,
})

const nav = (url: string) => Navigate.make({ url, isReplace: false })

describe("alerts hub: anomalies", () => {
	it("the Anomalies filter lists anomaly incidents alone, and turning it off drops its status and service", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(answers({}))
					s.expect(text("Payment p95 latency")).toExist()
					s.click(button(/^Anomalies/)).expectExact(nav("/alerts?signal=anomaly"))
					s.resolve(Navigate, Component.noop)
					const on = yield* given(
						answers({ signal: "anomaly", serviceName: "checkout", anomalyStatus: "all" }),
					)
					on.click(button(/^Anomalies/)).expectExact(nav("/alerts"))
					on.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the anomaly view shows open anomalies by their group, without other rules' incidents", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(answers({ signal: "anomaly" }))
					s.expect(text("2 firing")).toExist()
					s.expect(link("Anomaly on checkout (production)")).toExist()
					s.expect(link("Anomaly on search (production)")).toExist()
					s.expect(link("Payment p95 latency")).toBeAbsent()
					// The severity is the whole reading: no threshold, no dash placeholder.
					s.expect(text("Critical")).toExist()
					s.expect(text(/^ \/ /)).toBeAbsent()
					// Resolved anomalies wait behind the status switch.
					s.expect(link("Anomaly on checkout (staging)")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a service and the resolved status narrow the view, as the old anomalies links did", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						answers({ signal: "anomaly", serviceName: "checkout", anomalyStatus: "resolved" }),
					)
					s.expect(link("Anomaly on checkout (staging)")).toExist()
					s.expect(link("Anomaly on checkout (production)")).toBeAbsent()
					// The hub holds 30 days of incidents, and the heading says so.
					s.expect(text("Resolved in the last 30 days")).toExist()
					s.expect(link("Anomaly on search (production)")).toBeAbsent()
					s.click(button("Remove checkout")).expectExact(
						nav("/alerts?signal=anomaly&anomalyStatus=resolved"),
					)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with no anomalies the view says what the detector watches", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						answers({ signal: "anomaly" }, [incidentRow({ rule_name: "Payment p95 latency" })]),
					)
					s.expect(text("No anomalies")).toExist()
					s.expect(text(/^Maple watches error rate, latency, throughput/)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("narrowed to a service, the chip counts and the empty state speak for that service", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const checkout = yield* given(answers({ signal: "anomaly", serviceName: "checkout" }))
					checkout.expect(button(/^Anomalies\s*1$/)).toExist()
					const payments = yield* given(answers({ signal: "anomaly", serviceName: "payments" }))
					payments.expect(text(/on payments, and opens an anomaly/)).toExist()
					payments.expect(text(/every service/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with only resolved anomalies the open view still says there are none", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const open = yield* given(answers({ signal: "anomaly" }, [RESOLVED_CHECKOUT]))
					open.expect(text("No anomalies")).toExist()
					open.expect(text(/^No rule fired/)).toBeAbsent()
					const all = yield* given(
						answers({ signal: "anomaly", anomalyStatus: "all" }, [RESOLVED_CHECKOUT]),
					)
					all.expect(link("Anomaly on checkout (staging)")).toExist()
					all.expect(text(/^No rule fired/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the rules list marks the default anomaly rule, reads scopes, and offers no way to turn it off", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(answers({ tab: "rules" }))
					s.expect(text("Default")).toExist()
					s.expect(text("Anomaly · all services · all environments · all signals")).toExist()
					s.expect(text("Anomaly · checkout · production · Error rate, p95 latency")).toExist()
					s.expect(text("Warning anomaly open")).toExist()
					const toggle = (n: number) =>
						Msg.PickedRowAction({
							menuId: ruleMenuId(Schema.decodeSync(AlertRuleId)(ruleId(n)), UNTAGGED_KEY),
							value: "toggle",
						})
					// A scoped anomaly rule turns off like any rule; the default one does not.
					const scoped = yield* story(answers({ tab: "rules" }))
					scoped.send(toggle(8)).expectExact(ToggleRule)
					expect(scoped.model.togglingRuleId).toBe(ruleId(8))
					scoped.resolve(ToggleRule, Msg.CompletedToggleRule({ isFailed: false }))
					const byDefault = yield* story(answers({ tab: "rules" }))
					byDefault.send(toggle(7))
					expect(byDefault.model.togglingRuleId).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an unrouted default anomaly rule is normal; an unrouted scoped one is a blind spot", async () => {
		const withScoped = (rules: ReadonlyArray<AlertRuleRow>) =>
			given({
				...answers({}, undefined, rules),
				states: [stateRow(7, { last_value: 0 }), stateRow(9, { last_value: 0 })],
			})
		await expect(
			run(
				Effect.gen(function* () {
					const plain = yield* withScoped([defaultAnomalyRuleRow()])
					plain.expect(text("Unrouted")).toBeAbsent()
					const blind = yield* withScoped([
						defaultAnomalyRuleRow(),
						scopedAnomalyRuleRow(8),
						{
							...scopedAnomalyRuleRow(9),
							name: "Search anomalies",
							thresholds_json: defaultAnomalyRuleRow().thresholds_json,
							destination_ids_json: [],
						},
					])
					blind.expect(text("Unrouted")).toExist()
					blind.expect(text("Search anomalies")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
