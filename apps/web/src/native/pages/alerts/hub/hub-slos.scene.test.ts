// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { sloHref } from "../../../../page/alerts/shared/slo-commands"
import {
	budgetIncidentRow,
	burnIncidentRow,
	checkoutSlo,
	SLO_RULE_UUID,
	searchSlo,
	sloStatus,
	sloUuid,
} from "../../../../page/alerts/shared/slo-test-fixtures"
import { incidentRow } from "../../../../page/kit/alert-test-rows"
import { Navigate } from "../../../app-requests"
import type { SloListRow } from "../../../queries/alerts-hub"
import { RefreshHubReads } from "../../../queries/alerts-hub"
import { HubMessage as Msg } from "./messages"
import { button, given, inside, link, run, story, text } from "./scene"
import { ENGINEER, MEMBER } from "./states"

const table = HtmlLocator.role("table", { name: "SLOs" })
const meter = (name?: string) => HtmlLocator.role("meter", name === undefined ? {} : { name })
const HEALTHY_AND_BURNING: ReadonlyArray<SloListRow> = [
	{ slo: checkoutSlo(), status: sloStatus("burning") },
	{ slo: searchSlo(), status: sloStatus("healthy", { sloId: sloUuid(2), targetPercent: 99.5 }) },
]

const onSlos = (
	rows: ReadonlyArray<SloListRow>,
	options: Readonly<{
		grants?: ReadonlyArray<Policy.Permission>
		incidents?: ReadonlyArray<AlertIncidentRow>
	}> = {},
) =>
	given({
		at: { tab: "slos" },
		grants: options.grants ?? ENGINEER,
		slos: { ok: rows },
		incidents: options.incidents,
	})

describe("alerts hub, SLOs tab", () => {
	it("the SLOs and their statuses are read only while the tab is open", async () => {
		const reads = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
			Arr.some(s.queryInfo, (info) => info.name === "slos" && info.args !== undefined)
		await expect(
			run(
				Effect.gen(function* () {
					expect(reads(yield* given({ grants: ENGINEER }))).toBe(false)
					expect(reads(yield* onSlos([]))).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org without SLOs is told what one is and offered the first; a member gets no way to create one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos([])
					s.expect(text("No SLOs yet")).toExist()
					s.expect(
						text(
							"An SLO sets the share of a service's requests that must succeed or stay fast, and alerts when the error budget burns too fast.",
						),
					).toExist()
					s.expect(link("New SLO")).toHaveAttribute("href", "/alerts/slos/new")
					const member = yield* onSlos([], { grants: MEMBER })
					member.expect(text("No SLOs yet")).toExist()
					member.expect(link("New SLO")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each row names the SLO, its indicator and target, links to its page, and reads its figures", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos(HEALTHY_AND_BURNING)
					s.expect(inside(table, link("Checkout API"))).toHaveAttribute(
						"href",
						sloHref(checkoutSlo().id),
					)
					s.expect(inside(table, text("checkout · production"))).toExist()
					s.expect(inside(table, text("Availability"))).toExist()
					s.expect(inside(table, text("99.9% over 30 days"))).toExist()
					s.expect(inside(table, text("Latency < 500 ms"))).toExist()
					s.expect(inside(table, text("99.5% over 28 days"))).toExist()
					// Burning: 12% left, the 5m window at 18.2x is the fastest.
					s.expect(inside(table, text("12%"))).toExist()
					s.expect(inside(table, text("18x"))).toExist()
					s.expect(inside(table, meter("12% of the error budget left"))).toExist()
					// Healthy: 62% left, the 30m window at 0.6x the fastest.
					s.expect(inside(table, text("62%"))).toExist()
					s.expect(inside(table, text("0.6x"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the readout counts the SLOs, the burning ones and those out of budget", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos([
						...HEALTHY_AND_BURNING,
						{
							slo: checkoutSlo({ id: sloUuid(3), name: "Payments" }),
							status: sloStatus("exhausted"),
						},
					])
					s.expect(text(/^3\s*SLOs$/u)).toExist()
					s.expect(text(/^1\s*burning$/u)).toExist()
					s.expect(text(/^1\s*out of budget$/u)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an SLO whose tiers hold through an outage still counts as burning while its incident is open", async () => {
		const rows: ReadonlyArray<SloListRow> = [
			{ slo: checkoutSlo(), status: sloStatus("holding") },
			{ slo: searchSlo(), status: sloStatus("healthy", { sloId: sloUuid(2), targetPercent: 99.5 }) },
		]
		const incident = incidentRow({ rule_id: SLO_RULE_UUID, signal_type: "slo_burn_rate", status: "open" })
		await expect(
			run(
				Effect.gen(function* () {
					const quiet = yield* onSlos(rows)
					quiet.expect(text(/^0\s*burning$/u)).toExist()
					const open = yield* onSlos(rows, { incidents: [incident] })
					open.expect(text(/^1\s*burning$/u)).toExist()
					open.expect(inside(table, text("Incident open"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("alerting reads as on, off, or an open incident on the SLO's rule", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const open = yield* onSlos(HEALTHY_AND_BURNING, {
						incidents: [
							incidentRow({
								rule_id: SLO_RULE_UUID,
								signal_type: "slo_burn_rate",
								status: "open",
							}),
						],
					})
					open.expect(inside(table, text("Incident open"))).toExist()
					open.expect(inside(table, text("Alerting off"))).toExist()
					const quiet = yield* onSlos(HEALTHY_AND_BURNING)
					quiet.expect(inside(table, text("Alerting on"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an SLO whose only open incident is the spent budget reads Budget spent, not burning", async () => {
		const rows: ReadonlyArray<SloListRow> = [{ slo: checkoutSlo(), status: sloStatus("exhausted") }]
		await expect(
			run(
				Effect.gen(function* () {
					const budgetOnly = yield* onSlos(rows, { incidents: [budgetIncidentRow()] })
					budgetOnly.expect(inside(table, text("Budget spent"))).toExist()
					budgetOnly.expect(inside(table, text("Incident open"))).toBeAbsent()
					budgetOnly.expect(text(/^0\s*burning$/u)).toExist()
					budgetOnly.expect(text(/^1\s*out of budget$/u)).toExist()
					// With a burn incident open beside it, the burn is what the row reads.
					const both = yield* onSlos(rows, { incidents: [budgetIncidentRow(), burnIncidentRow()] })
					both.expect(inside(table, text("Incident open"))).toExist()
					both.expect(inside(table, text("Budget spent"))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a budget incident does not hold an outage's tiers open as burning", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos([{ slo: checkoutSlo(), status: sloStatus("holding") }], {
						incidents: [budgetIncidentRow()],
					})
					s.expect(text(/^0\s*burning$/u)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an SLO that counted no events reads No data with why, never a full budget bar", async () => {
		const silent = checkoutSlo({ id: sloUuid(5), name: "Signup flow", environments: ["prod"] })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos([
						...HEALTHY_AND_BURNING,
						{ slo: silent, status: sloStatus("no-data", { sloId: silent.id }) },
					])
					s.expect(inside(table, text("No data"))).toExist()
					s.expect(
						inside(
							table,
							HtmlLocator.role("img", {
								name: /Environments are free text: prod does not match/u,
							}),
						),
					).toExist()
					s.expect(inside(table, text("100%"))).toBeAbsent()
					s.expect(inside(table, meter("100% of the error budget left"))).toBeAbsent()
					s.expect(text(/^1\s*without data$/u)).toExist()
					s.expect(text(/^0\s*out of budget$/u)).toExist()
					// With every SLO counting events the readout does not mention data at all.
					const counted = yield* onSlos(HEALTHY_AND_BURNING)
					counted.expect(text(/without data$/u)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a budget overspent on a handful of events is not counted as out of budget", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos([{ slo: checkoutSlo(), status: sloStatus("sparse") }])
					s.expect(text(/^0\s*out of budget$/u)).toExist()
					s.expect(text(/^0\s*burning$/u)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed status read keeps the rows' names, shows no figures and says the figures are unavailable", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const one = yield* onSlos([{ slo: checkoutSlo(), status: null }])
					one.expect(inside(table, link("Checkout API"))).toExist()
					one.expect(inside(table, meter())).toBeAbsent()
					const two = yield* onSlos([
						{ slo: checkoutSlo(), status: null },
						{ slo: checkoutSlo({ id: sloUuid(3), name: "Payments" }), status: null },
					])
					two.expect(text(/^2\s*SLOs$/u)).toExist()
					two.expect(text(/figures unavailable$/u)).toExist()
					two.expect(text(/^0\s*burning$/u)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed list read says so with a retry that reads again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						at: { tab: "slos" },
						grants: ENGINEER,
						slos: { failed: "boom" },
					})
					s.expect(text("Couldn't load SLOs")).toExist()
					s.click(button("Try again")).expectExact(RefreshHubReads.make({ section: "slos" }))
					s.resolve(RefreshHubReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the header's one primary action is New SLO here, for admins only, and the Inbox's menu offers it too", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSlos(HEALTHY_AND_BURNING)
					s.expect(link("New SLO")).toHaveAttribute("href", "/alerts/slos/new")
					s.expect(link("New rule")).toBeAbsent()
					s.expect(button("More rule types")).toBeAbsent()
					const member = yield* onSlos(HEALTHY_AND_BURNING, { grants: MEMBER })
					member.expect(link("New SLO")).toBeAbsent()
					member.expect(link("New rule")).toBeAbsent()
					const inbox = yield* story({ grants: ENGINEER })
					inbox
						.send(Msg.PickedNewRule({ value: "slo" }))
						.expectExact(Navigate.make({ url: "/alerts/slos/new", isReplace: false }))
					inbox.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("alerts hub inbox, SLO incidents", () => {
	it("an org whose only rules are SLOs' sees their open incidents, not the empty state", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						rules: [],
						incidents: [
							incidentRow({
								rule_name: "SLO burn: Checkout API",
								signal_type: "slo_burn_rate",
								comparator: "gte",
								threshold: 6,
								last_observed_value: 16.1,
								group_key: "__total__",
							}),
						],
					})
					s.expect(link("Checkout API is burning its error budget")).toExist()
					s.expect(text(/__total__/u)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
