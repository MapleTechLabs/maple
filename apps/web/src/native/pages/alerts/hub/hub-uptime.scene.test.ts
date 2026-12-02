// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { incidentRow } from "../../../../page/kit/alert-test-rows"
import { monitorHref } from "../../../../page/kit/uptime/commands"
import type { UptimeMonitor } from "../../../../page/kit/uptime/derive"
import { downMonitor, httpMonitor, monitorId, pausedMonitor } from "../../../../page/kit/uptime/test-monitors"
import { Navigate, ShowToast } from "../../../app-requests"
import { RefreshHubReads } from "../../../queries/alerts-hub"
import { monitorMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, type Given, given, link, run, story, text } from "./scene"
import { ENGINEER, MEMBER } from "./states"
import { DeleteMonitor, ToggleMonitor } from "./writes"

/** Custom roles: uptime checks without alert rules, and alert rules without uptime checks. */
const UPTIME_ONLY: ReadonlyArray<Policy.Permission> = ["telemetry:read", "uptime_monitors:manage"]
const ALERTS_ONLY: ReadonlyArray<Policy.Permission> = ["telemetry:read", "alerts:manage"]
const THREE = [httpMonitor(), downMonitor(), pausedMonitor()]
const GROUPED = [
	httpMonitor(),
	downMonitor({ service_name: "payments-api" }),
	httpMonitor({ id: monitorId(4), name: "cron-heartbeat", service_name: null }),
]
const NAMESPACES = { "checkout-api": "shop", "payments-api": "billing" }
const denial = HtmlLocator.role("group", { name: Policy.denialFor("uptime_monitors:manage").message })

const onUptime = (monitors: ReadonlyArray<UptimeMonitor>, extra: Partial<Given> = {}): Given => ({
	at: { tab: "uptime" },
	grants: ENGINEER,
	monitors: { ok: monitors },
	namespaces: { ok: {} },
	...extra,
})

describe("alerts hub inbox, uptime incidents", () => {
	it("an uptime incident reads as its monitor being down, without the ungrouped key", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						rules: [],
						incidents: [
							incidentRow({
								rule_name: "checkout-api",
								signal_type: "uptime",
								comparator: "gte",
								threshold: 1,
								last_observed_value: 1,
								group_key: "__total__",
							}),
						],
					})
					s.expect(link("checkout-api is down")).toExist()
					s.expect(text(/__total__/u)).toBeAbsent()
					s.expect(text("Down / Down")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("alerts hub, Uptime tab", () => {
	it("a row's subline names the type and the target, and drops a target the name repeats", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						onUptime([
							httpMonitor(),
							httpMonitor({ id: monitorId(5), name: "api.acme.dev/checkout/health" }),
						]),
					)
					s.expect(text("HTTP · api.acme.dev/checkout/health")).toExist()
					// The second row's subline is the type alone; there is no Type column to match instead.
					s.expect(text("HTTP")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the monitors and the namespaces they group by are read only when the Uptime tab is open", async () => {
		const reads = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
			Arr.map(
				Arr.filter(s.queryInfo, (info) => info.args !== undefined),
				(info) => info.name,
			)
		await expect(
			run(
				Effect.gen(function* () {
					expect(reads(yield* given({ grants: ENGINEER }))).not.toContain("monitors")
					expect(reads(yield* given(onUptime([])))).toEqual(
						expect.arrayContaining(["monitors", "namespaces"]),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("monitors sit under their service's namespace, unlinked ones under No namespace; none without namespaces", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(onUptime(GROUPED, { namespaces: { ok: NAMESPACES } }))
					s.expect(text("shop")).toExist()
					s.expect(text("billing")).toExist()
					s.expect(text("No namespace")).toExist()
					s.expect(link("cron-heartbeat")).toExist()
					const plain = yield* given(onUptime(GROUPED))
					plain.expect(text("No namespace")).toBeAbsent()
					plain.expect(link("checkout-api")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a pinned namespace lists only its own monitors, without a header", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						onUptime(GROUPED, { namespaces: { ok: NAMESPACES }, pinnedNamespace: "billing" }),
					)
					s.expect(link("payments-api")).toExist()
					s.expect(link("checkout-api")).toBeAbsent()
					s.expect(link("cron-heartbeat")).toBeAbsent()
					s.expect(text("No namespace")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a populated tab sums the monitors, reads each row's percentiles and links each row to its page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(onUptime(THREE))
					s.expect(text(/^3\s*monitors$/)).toExist()
					s.expect(text(/^1\s*down$/)).toExist()
					s.expect(text("Down 6m")).toExist()
					s.expect(text("Paused")).toExist()
					s.expect(link("payments-api")).toHaveAttribute("href", monitorHref(downMonitor().id))
					// Recent durations 100 to 139 ms: nearest rank lands on 119, 137 and 139.
					const one = yield* given(onUptime([httpMonitor()]))
					one.expect(text("119 ms")).toExist()
					one.expect(text("137 ms")).toExist()
					one.expect(text("139 ms")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org without monitors is told what uptime checks are and offered the first one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(onUptime([]))
					s.expect(text("No uptime checks yet")).toExist()
					s.expect(link("New monitor")).toHaveAttribute("href", "/alerts/uptime/new")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member sees monitors with create locked, and keeps the row menus", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const empty = yield* given(onUptime([], { grants: MEMBER }))
					empty.expect(text("No uptime checks yet")).toExist()
					empty.expect(link("New monitor")).toBeAbsent()
					empty.expect(button("New monitor")).toBeDisabled()
					empty.expect(denial).toExist()
					const listed = yield* given(onUptime(THREE, { grants: MEMBER }))
					// The row menu stays, its items disabled with who can use them (hub.grants.test.ts).
					listed.expect(button(`Actions for ${httpMonitor().name}`)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a custom role with only uptime_monitors:manage creates monitors; alerts:manage alone does not", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const uptimeOnly = yield* given(onUptime([], { grants: UPTIME_ONLY }))
					uptimeOnly.expect(link("New monitor")).toHaveAttribute("href", "/alerts/uptime/new")
					const listed = yield* given(onUptime(THREE, { grants: UPTIME_ONLY }))
					listed.expect(link("New monitor")).toHaveAttribute("href", "/alerts/uptime/new")
					const alertsOnly = yield* given(onUptime([], { grants: ALERTS_ONLY }))
					alertsOnly.expect(link("New monitor")).toBeAbsent()
					alertsOnly.expect(denial).toExist()
					const alertsListed = yield* given(onUptime(THREE, { grants: ALERTS_ONLY }))
					alertsListed.expect(link("New monitor")).toBeAbsent()
					alertsListed.expect(button("New monitor")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed list read says so with a retry that reads again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...onUptime([]), monitors: { failed: "boom" } })
					s.expect(text("Couldn't load monitors")).toExist()
					s.click(button("Try again")).expectExact(RefreshHubReads.make({ section: "monitors" }))
					s.resolve(RefreshHubReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Down segment keeps only the monitors that are down", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(onUptime(THREE))
					s.click(button("Down 1"))
					s.expect(link("payments-api")).toExist()
					s.expect(link("checkout-api")).toBeAbsent()
					s.expect(link("legacy-api")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Clear filters on an empty result resets the query, status and type", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						onUptime(THREE, {
							model: {
								uptimeQuery: "nothing-matches",
								uptimeStatus: "down",
								uptimeKind: "tcp",
							},
						}),
					)
					s.click(button("Clear filters"))
					s.expect(link("payments-api")).toExist()
					s.expect(link("checkout-api")).toExist()
					s.expect(link("legacy-api")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Pause from a row menu PATCHes once, and the write reads the list again", async () => {
		const target = httpMonitor()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(onUptime(THREE))
					s.send(
						Msg.PickedRowAction({ menuId: monitorMenuId(target.id), value: "toggle" }),
					).expectExact(ToggleMonitor.make({ monitorId: target.id, enabled: false }))
					s.keepPending(ToggleMonitor)
					s.send(
						Msg.PickedRowAction({ menuId: monitorMenuId(target.id), value: "toggle" }),
					).expectExact(ToggleMonitor)
					s.resolve(
						ToggleMonitor,
						Msg.SucceededToggleMonitor({ monitor: { ...target, enabled: false } }),
					).expectExact(
						ShowToast.make({ type: "success", title: "Monitor paused", description: "" }),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Delete from a row menu confirms, deletes that monitor once and says so", async () => {
		const target = downMonitor()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(onUptime(THREE))
					s.send(Msg.PickedRowAction({ menuId: monitorMenuId(target.id), value: "delete" }))
					expect(s.model.confirmDeleteMonitorId).toBe(target.id)
					s.send(Msg.ClickedConfirmDeleteMonitor()).expectExact(
						DeleteMonitor.make({ monitorId: target.id }),
					)
					s.keepPending(DeleteMonitor)
					// A second confirm while the first is in flight sends nothing.
					s.send(Msg.ClickedConfirmDeleteMonitor()).expectExact(DeleteMonitor)
					s.resolve(DeleteMonitor, Msg.SucceededDeleteMonitor()).expectExact(
						ShowToast.make({ type: "success", title: "Monitor deleted", description: "" }),
					)
					expect(s.model.deletingMonitorId).toBeNull()
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the header's one primary action is New monitor here, for admins only", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(onUptime(THREE))
					s.expect(link("New monitor")).toHaveAttribute("href", "/alerts/uptime/new")
					s.expect(link("New rule")).toBeAbsent()
					s.expect(button("More rule types")).toBeAbsent()
					const scoped = yield* given(
						onUptime(THREE, { at: { tab: "uptime", serviceName: "checkout-api" } }),
					)
					scoped
						.expect(link("New monitor"))
						.toHaveAttribute("href", "/alerts/uptime/new?serviceName=checkout-api")
					// The empty state offers the first check itself, so the header stays empty.
					const empty = yield* given(onUptime([]))
					empty.expect(text("No uptime checks yet")).toExist()
					empty.expect(link("New monitor")).toHaveCount(1)
					const member = yield* given(onUptime(THREE, { grants: MEMBER }))
					member.expect(link("New monitor")).toBeAbsent()
					member.expect(link("New rule")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("on the Inbox the New rule link and chevron show, and Uptime check goes to the uptime form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...onUptime(THREE), at: {} })
					s.expect(link("New rule")).toHaveAttribute("href", "/alerts/create")
					s.expect(button("More rule types")).toExist()
					const picked = yield* story({ ...onUptime(THREE), at: {} })
					picked
						.send(Msg.PickedNewRule({ value: "uptime" }))
						.expectExact(Navigate.make({ url: "/alerts/uptime/new", isReplace: false }))
					picked.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
