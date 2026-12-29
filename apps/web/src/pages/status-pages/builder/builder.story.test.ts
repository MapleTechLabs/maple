// The builder's update, as the Foldkit builder's scene tests drove it: the list it starts with,
// the order, groups, the Add sheet, the create and the preview's debounce.
import { Component } from "effect/ui"

import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { downMonitor, heartbeatMonitor, httpMonitor } from "../../../kit/uptime/test-monitors"
import { statusPage } from "../model/shared/test-pages"
import { Navigate } from "../../../app-requests"
import { statusPageHref } from "../api"
import { monitorKey, PickerMessage } from "../shared/picker"
import { argsOf, entered, named, pendingNames, picker, rowNames, tcpMonitor } from "./builder-test-kit"
import {
	BuilderMessage as Msg,
	CreateBuilderMonitor,
	CreateBuilderPage,
	SetBuilderCustomDomain,
	TrackPageCreated,
} from "./messages"
import { orderedRows } from "./state"

it("status page builder: the list", () => {
	{
		// a small org starts with every monitor on the page except heartbeats
		const s = entered([httpMonitor(), downMonitor(), tcpMonitor(), heartbeatMonitor()])
		expect.soft(rowNames(s.model)).toEqual(["checkout-api", "payments-api", "postgres"])
		expect.soft(pendingNames(s)).toContain("statusPageBuilder/WaitPreview")
	}
	{
		// a group moves with its rows among the groups, and the page lists them in that order
		const s = named(entered([httpMonitor(), downMonitor(), tcpMonitor()]))
			.send(Msg.ClickedRow({ key: monitorKey(downMonitor().id) }))
			.send(Msg.PickedGroup({ group: "Payments" }))
			.send(Msg.DroppedGroup({ group: "Payments", index: 0 }))
		expect
			.soft(Arr.map(orderedRows(s.model), (row) => row.form.name))
			.toEqual(["payments-api", "checkout-api", "postgres"])
		s.send(Msg.PressedMoveGroup({ group: "Payments", offset: 1 }))
		expect.soft(pendingNames(s)).toContain("statusPageBuilder/Focus")
		expect
			.soft(Arr.map(orderedRows(s.model), (row) => row.form.name))
			.toEqual(["checkout-api", "postgres", "payments-api"])
	}
})

it("status page builder: the Add sheet", () => {
	{
		// Escape while a monitor is being created keeps the sheet, so a second create cannot start
		const s = entered([httpMonitor()])
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedOpenUrl()))
			.send(picker(PickerMessage.ChangedUrl({ value: "api.acme.com" })))
			.send(picker(PickerMessage.SubmittedUrl()))
			.keepPending(CreateBuilderMonitor)
			.send(Msg.RequestedCloseAddSheet())
		expect.soft(s.model.isAddOpen).toBe(true)
		expect.soft(s.model.addPicker.isCreatingMonitor).toBe(true)
	}
	{
		// a component without a monitor gets a name and a manual status
		const s = named(entered([]))
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedAddManual()))
		const key = s.model.addPicker.autofocusKey ?? ""
		expect.soft(key).not.toBe("")
		s.send(picker(PickerMessage.ChangedRowName({ key, value: "Docs" })))
			.send(picker(PickerMessage.PickedRowStatus({ key, value: "degraded" })))
			.send(Msg.ClickedSubmitAdd())
			.send(Msg.ClickedSubmit({ mode: "publish" }))
		expect.soft(argsOf(s, "statusPageBuilder/CreatePage")).toMatchObject({
			payload: {
				components: [
					{ name: "Docs", monitor_id: null, manual_status: "degraded", show_uptime: true },
				],
			},
		})
	}
})

const DOMAIN = {
	object: "status_page_custom_domain" as const,
	available: true,
	cname_target: "status-domains.maple.dev",
	hostname: "status.acme.com",
	status: "pending_dns" as const,
	dns_records: [],
	last_error: null,
	last_checked_at: null,
	activated_at: null,
	created_at: null,
}

describe("status page builder: the create", () => {
	it("with a custom domain, the page is created, the domain set, and the page opens on its DNS records", () => {
		const page = statusPage()
		const s = named(entered([httpMonitor()]))
			.send(Msg.ChangedCustomDomain({ value: " Status.Acme.com " }))
			.send(Msg.ClickedSubmit({ mode: "publish" }))
			.resolve(CreateBuilderPage, Msg.SucceededCreate({ mode: "publish", page }))
		expect(s.model.submitting).toBe("publish")
		expect(pendingNames(s)).not.toContain("app/Navigate")
		expect(argsOf(s, "statusPageBuilder/SetCustomDomain")).toMatchObject({ hostname: "status.acme.com" })
		s.resolve(TrackPageCreated, Component.noop)
		s.resolve(
			SetBuilderCustomDomain,
			Msg.CompletedSetCustomDomain({ page, hostname: DOMAIN.hostname, failure: null }),
		)
		expect(argsOf(s, "app/Navigate")).toMatchObject({
			url: statusPageHref(page.id, "settings", "basic"),
			toast: { type: "success" },
		})
		s.resolve(Navigate, Component.noop)
		s.send(
			Msg.CompletedSetCustomDomain({
				page,
				hostname: null,
				failure: toLoadFailure(new Error("Custom domains are unavailable")),
			}),
		)
		expect(argsOf(s, "app/Navigate")).toMatchObject({
			url: statusPageHref(page.id, "settings", "basic"),
			toast: { type: "error", title: "Acme Status created, but its custom domain wasn't set" },
		})
		s.resolve(Navigate, Component.noop)
	})
})

it("status page builder: leaving asks once the page has a name", () => {
	const s = entered([httpMonitor()])
	expect.soft(s.subscriptions).toContain("blocking:false")
	expect.soft(named(s).subscriptions).toContain("blocking:true")
})

it("status page builder: leaving asks about component and look edits before there is a name", () => {
	const key = monitorKey(httpMonitor().id)
	const opened = entered([httpMonitor()]).send(Msg.ClickedRow({ key }))
	expect.soft(opened.subscriptions).toContain("blocking:false")
	expect
		.soft(opened.send(Msg.ChangedRowField({ field: "name", value: "Checkout" })).subscriptions)
		.toContain("blocking:true")
	expect
		.soft(entered([httpMonitor()]).send(Msg.PickedAppearance({ appearance: "dark" })).subscriptions)
		.toContain("blocking:true")
	expect
		.soft(entered([httpMonitor()]).send(Msg.PickedPreviewScheme({ scheme: "dark" })).subscriptions)
		.toContain("blocking:false")
})
