import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Array as Arr, Effect } from "effect"
import { expect, it } from "vitest"

import type { UptimeMonitor } from "../../../kit/uptime/derive"
import { downMonitor, httpMonitor, monitorId, pausedMonitor } from "../../../kit/uptime/test-monitors"
import { Navigate, ShowToast } from "../../../app-requests"

import { monitorMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, type Given, given, link, run, story, text } from "./scene"
import { ENGINEER, MEMBER } from "./states"
import { ToggleMonitor } from "./writes"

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

it("alerts hub, Uptime tab", async () => {
	// the monitors and the namespaces they group by are read only when the Uptime tab is open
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

	// a pinned namespace lists only its own monitors, without a header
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

	// a member sees monitors with create locked, and keeps the row menus
	await expect(
		run(
			Effect.gen(function* () {
				const empty = yield* given(onUptime([], { grants: MEMBER }))
				empty.expect(text("No monitors yet")).toExist()
				empty.expect(link("New monitor")).toBeAbsent()
				empty.expect(button("New monitor")).toBeDisabled()
				empty.expect(denial).toExist()
				const listed = yield* given(onUptime(THREE, { grants: MEMBER }))
				// The row menu stays, its items disabled with who can use them (hub.grants.test.ts).
				listed.expect(button(`Actions for ${httpMonitor().name}`)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a custom role with only uptime_monitors:manage creates monitors; alerts:manage alone does not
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

	// the search, status and type are the URL's, so Back from a monitor and a shared link keep them
	const down = downMonitor()
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given(onUptime(THREE, { at: { tab: "uptime", q: "api", status: "down" } }))
				s.expect(
					HtmlLocator.role("textbox", { name: "Filter monitors by name or target" }),
				).toHaveValue("api")
				s.expect(link(down.name)).toExist()
				s.expect(link(httpMonitor().name)).toBeAbsent()
				const typed = yield* story(onUptime(THREE, { at: { tab: "uptime", status: "down" } }))
				typed
					.send(Msg.ChangedUptimeQuery({ value: "pay" }))
					.expectExact(Navigate.make({ url: "/alerts/uptime?status=down&q=pay", isReplace: true }))
				typed.resolve(Navigate, Component.noop)
				typed
					.send(Msg.ClickedClearUptimeFilters())
					.expectExact(Navigate.make({ url: "/alerts/uptime", isReplace: false }))
				typed.resolve(Navigate, Component.noop)
				const rules = yield* story({ at: { tab: "rules" }, grants: ENGINEER })
				rules
					.send(Msg.ChangedRulesQuery({ value: "checkout" }))
					.expectExact(Navigate.make({ url: "/alerts/rules?q=checkout", isReplace: true }))
				rules.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// Pause from a row menu PATCHes once, and the write reads the list again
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
				).expectExact(ShowToast.make({ type: "success", title: "Monitor paused", description: "" }))
				s.resolve(ShowToast, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})
