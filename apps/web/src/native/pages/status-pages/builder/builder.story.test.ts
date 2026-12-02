// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The builder's update, as the Foldkit builder's scene tests drove it: the list it starts with,
// the order, groups, the Add sheet, the create and the preview's debounce.
import { Component } from "@effect/ui"
import { StatusPageSlugTakenError } from "@maple/domain/http"
import { StatusPagePreviewParams } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	downMonitor,
	heartbeatMonitor,
	httpMonitor,
	monitorId,
} from "../../../../page/kit/uptime/test-monitors"
import { statusPage } from "../../../../page/status-pages/shared/test-pages"
import { Navigate } from "../../../app-requests"
import { statusPageHref } from "../api"
import { monitorKey, PickerMessage } from "../shared/picker"
import { argsOf, entered, named, pendingNames, picker, rowNames, tcpMonitor } from "./builder-test-kit"
import {
	BuilderMessage as Msg,
	CreateBuilderMonitor,
	CreateBuilderPage,
	FetchBuilderPreview,
	SetBuilderCustomDomain,
	TrackBuilderMonitorCreated,
	TrackPageCreated,
} from "./messages"
import { orderedRows, previewDraft } from "./state"

const MANY = Arr.makeBy(9, (index) => httpMonitor({ id: monitorId(index), name: `m${index}` }))

describe("status page builder: the list", () => {
	it("a small org starts with every monitor on the page except heartbeats", () => {
		const s = entered([httpMonitor(), downMonitor(), tcpMonitor(), heartbeatMonitor()])
		expect(rowNames(s.model)).toEqual(["checkout-api", "payments-api", "postgres"])
		expect(pendingNames(s)).toContain("statusPageBuilder/WaitPreview")
	})

	it("past eight monitors the page starts empty, and the monitors are added from the sheet", () => {
		const s = entered(MANY)
		expect(s.model.rows).toEqual([])
		s.send(Msg.ClickedAddComponents())
		expect(s.model.isAddOpen).toBe(true)
		expect(Arr.some(s.model.addPicker.rows, (row) => row.isChecked)).toBe(false)
		s.send(picker(PickerMessage.ToggledRow({ key: monitorKey(monitorId(2)) }))).send(
			Msg.ClickedSubmitAdd(),
		)
		expect(rowNames(s.model)).toEqual(["m2"])
		expect(s.model.isAddOpen).toBe(false)
	})

	it("the sheet offers only the monitors not on the page yet", () => {
		const s = entered([httpMonitor(), downMonitor(), heartbeatMonitor()]).send(Msg.ClickedAddComponents())
		expect(Arr.map(s.model.addPicker.rows, (row) => row.name)).toEqual(["nightly-billing-export"])
	})

	it("the address follows the name until it is typed", () => {
		const s = entered([httpMonitor()]).send(Msg.ChangedName({ value: "Acme Cloud Status" }))
		expect(s.model.slug).toBe("acme-cloud-status")
		s.send(Msg.ChangedSlug({ value: "status" })).send(Msg.ChangedName({ value: "Acme" }))
		expect(s.model.slug).toBe("status")
		expect(s.model.name).toBe("Acme")
	})

	it("a row opens in place, renames, and moves within its group with focus kept on its grip", () => {
		const key = monitorKey(downMonitor().id)
		const s = entered([httpMonitor(), downMonitor(), tcpMonitor()])
			.send(Msg.ClickedRow({ key }))
			.send(Msg.ChangedRowField({ field: "name", value: "Payments" }))
			.send(Msg.PressedMoveRow({ key, offset: -1 }))
		expect(pendingNames(s)).toContain("statusPageBuilder/Focus")
		expect(rowNames(s.model)).toEqual(["Payments", "checkout-api", "postgres"])
		expect(s.model.openKey).toBe(key)
		s.send(Msg.DroppedRow({ key: monitorKey(tcpMonitor().id), index: 0 }))
		expect(rowNames(s.model)).toEqual(["postgres", "Payments", "checkout-api"])
	})

	it("Group is created or picked, and the page lists each group together", () => {
		const s = named(entered([httpMonitor(), downMonitor(), tcpMonitor()]))
			.send(Msg.ClickedRow({ key: monitorKey(httpMonitor().id) }))
			.send(Msg.SearchedGroup({ query: " Core " }))
			.send(Msg.PickedGroup({ group: "Core" }))
		expect(s.model.groupQuery).toBe("")
		s.send(Msg.ClickedRow({ key: monitorKey(tcpMonitor().id) })).send(Msg.PickedGroup({ group: "Core" }))
		s.send(Msg.ClickedSubmit({ mode: "publish" }))
		expect(argsOf(s, "statusPageBuilder/CreatePage")).toMatchObject({
			payload: {
				components: [
					{ name: "checkout-api", group: "Core" },
					{ name: "postgres", group: "Core" },
					{ name: "payments-api", group: null },
				],
			},
		})
	})

	it("a group moves with its rows among the groups, and the page lists them in that order", () => {
		const s = named(entered([httpMonitor(), downMonitor(), tcpMonitor()]))
			.send(Msg.ClickedRow({ key: monitorKey(downMonitor().id) }))
			.send(Msg.PickedGroup({ group: "Payments" }))
			.send(Msg.DroppedGroup({ group: "Payments", index: 0 }))
		expect(Arr.map(orderedRows(s.model), (row) => row.form.name)).toEqual([
			"payments-api",
			"checkout-api",
			"postgres",
		])
		s.send(Msg.PressedMoveGroup({ group: "Payments", offset: 1 }))
		expect(pendingNames(s)).toContain("statusPageBuilder/Focus")
		expect(Arr.map(orderedRows(s.model), (row) => row.form.name)).toEqual([
			"checkout-api",
			"postgres",
			"payments-api",
		])
	})

	it("Remove from page takes the row off", () => {
		const s = entered([httpMonitor(), downMonitor()]).send(
			Msg.ClickedRemoveRow({ key: monitorKey(httpMonitor().id) }),
		)
		expect(rowNames(s.model)).toEqual(["payments-api"])
	})
})

const MONITOR = httpMonitor({ id: monitorId(8), name: "api.acme.com" })

describe("status page builder: the Add sheet", () => {
	it("a pasted URL becomes an HTTP monitor, then a component on the page", () => {
		const s = entered([httpMonitor()])
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedOpenUrl()))
			.send(picker(PickerMessage.ChangedUrl({ value: "api.acme.com" })))
			.send(picker(PickerMessage.SubmittedUrl()))
		expect(argsOf(s, "statusPageBuilder/CreateMonitor")).toMatchObject({ url: "https://api.acme.com" })
		s.resolve(
			CreateBuilderMonitor,
			Msg.SucceededCreateMonitor({ session: s.model.addSession, monitor: MONITOR }),
		)
		expect(s.model.rows.at(-1)?.form).toMatchObject({ name: "api.acme.com", monitorId: MONITOR.id })
		expect(s.model.isAddOpen).toBe(false)
		expect(argsOf(s, "statusPageBuilder/TrackMonitorCreated")).toEqual({ kind: "http" })
		s.resolve(TrackBuilderMonitorCreated, Component.noop)
	})

	it("Escape while a monitor is being created keeps the sheet, so a second create cannot start", () => {
		const s = entered([httpMonitor()])
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedOpenUrl()))
			.send(picker(PickerMessage.ChangedUrl({ value: "api.acme.com" })))
			.send(picker(PickerMessage.SubmittedUrl()))
			.keepPending(CreateBuilderMonitor)
			.send(Msg.RequestedCloseAddSheet())
		expect(s.model.isAddOpen).toBe(true)
		expect(s.model.addPicker.isCreatingMonitor).toBe(true)
	})

	it("a monitor created for an earlier sheet joins the monitors but adds no rows to the sheet open now", () => {
		const s = entered([httpMonitor()]).send(Msg.ClickedAddComponents())
		const first = s.model.addSession
		s.send(Msg.RequestedCloseAddSheet()).send(Msg.ClickedAddComponents())
		const reopened = s.model
		s.send(Msg.SucceededCreateMonitor({ session: first, monitor: MONITOR }))
		expect(s.model.isAddOpen).toBe(true)
		expect(s.model.rows).toEqual(reopened.rows)
		expect(s.model.addPicker).toEqual(reopened.addPicker)
		expect(Arr.map(s.model.createdMonitors, (m) => m.id)).toContain(MONITOR.id)
		s.resolve(TrackBuilderMonitorCreated, Component.noop)
		s.send(Msg.RequestedCloseAddSheet())
		const closed = s.model.rows
		s.send(Msg.SucceededCreateMonitor({ session: first, monitor: MONITOR }))
		expect(s.model.rows).toEqual(closed)
		s.resolve(TrackBuilderMonitorCreated, Component.noop)
	})

	it("a URL the uptime form would refuse is refused here, without a create", () => {
		const s = entered([httpMonitor()])
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedOpenUrl()))
			.send(picker(PickerMessage.ChangedUrl({ value: "http://localhost:3000" })))
			.send(picker(PickerMessage.SubmittedUrl()))
		expect(pendingNames(s)).not.toContain("statusPageBuilder/CreateMonitor")
		expect(s.model.addPicker.urlIssue).not.toBeNull()
	})

	it("a component without a monitor gets a name and a manual status", () => {
		const s = named(entered([]))
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedAddManual()))
		const key = s.model.addPicker.autofocusKey ?? ""
		expect(key).not.toBe("")
		s.send(picker(PickerMessage.ChangedRowName({ key, value: "Docs" })))
			.send(picker(PickerMessage.PickedRowStatus({ key, value: "degraded" })))
			.send(Msg.ClickedSubmitAdd())
			.send(Msg.ClickedSubmit({ mode: "publish" }))
		expect(argsOf(s, "statusPageBuilder/CreatePage")).toMatchObject({
			payload: {
				components: [
					{ name: "Docs", monitor_id: null, manual_status: "degraded", show_uptime: true },
				],
			},
		})
	})

	it("an unnamed component never reaches a request: the preview leaves it out and Publish waits", () => {
		const s = named(entered([httpMonitor(), downMonitor()]))
			.send(Msg.ClickedRow({ key: monitorKey(downMonitor().id) }))
			.send(Msg.ChangedRowField({ field: "name", value: " " }))
		const draft = previewDraft(s.model)
		expect(Arr.map(draft.components, (component) => component.monitor_id)).toEqual([httpMonitor().id])
		// The args must encode: a blank name would fail the schema and crash the app.
		expect(Schema.encodeSync(StatusPagePreviewParams)(draft).components).toHaveLength(1)
		s.send(Msg.ClickedSubmit({ mode: "publish" }))
		expect(pendingNames(s)).not.toContain("statusPageBuilder/CreatePage")
	})

	it("keys pressed before the new row's input takes focus land in that row, not nowhere", () => {
		const s = entered([]).send(Msg.ClickedAddComponents()).send(picker(PickerMessage.ClickedAddManual()))
		const key = s.model.addPicker.autofocusKey ?? ""
		s.send(picker(PickerMessage.PressedKeyOnAdd({ key: "W" })))
			.send(picker(PickerMessage.PressedKeyOnAdd({ key: "Enter" })))
			.send(picker(PickerMessage.ChangedRowName({ key, value: "Website" })))
			.send(picker(PickerMessage.PressedKeyOnAdd({ key: "x" })))
		expect(Arr.map(s.model.addPicker.rows, (row) => row.name)).toEqual(["Website"])
	})

	it("a plan or URL error clears once a component is added another way", () => {
		const s = entered([httpMonitor()])
			.send(Msg.ClickedAddComponents())
			.send(picker(PickerMessage.ClickedOpenUrl()))
		s.send(
			Msg.FailedCreateMonitor({
				session: s.model.addSession,
				failure: toLoadFailure(
					new Error("This organization's plan doesn't include uptime monitors."),
				),
			}),
		)
		expect(s.model.addPicker.urlIssue).not.toBeNull()
		s.send(picker(PickerMessage.ClickedAddManual()))
		expect(s.model.addPicker.urlIssue).toBeNull()
	})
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

	it("a taken address blocks publishing until it changes, with focus back on the field", () => {
		const s = named(entered([httpMonitor()]))
			.send(Msg.ClickedSubmit({ mode: "publish" }))
			.resolve(
				CreateBuilderPage,
				Msg.FailedCreate({
					mode: "publish",
					failure: toLoadFailure(
						new StatusPageSlugTakenError({ slug: "acme-status", message: "taken" }),
					),
				}),
			)
		expect(s.model.takenSlug).toBe("acme-status")
		expect(argsOf(s, "statusPageBuilder/Focus")).toEqual({ id: "status-page-builder-slug" })
		s.send(Msg.ClickedSubmit({ mode: "publish" }))
		expect(pendingNames(s)).not.toContain("statusPageBuilder/CreatePage")
		s.send(Msg.ChangedSlug({ value: "acme-status-2" })).send(Msg.ClickedSubmit({ mode: "publish" }))
		expect(pendingNames(s)).toContain("statusPageBuilder/CreatePage")
		s.keepPending(CreateBuilderPage)
	})

	it("Publish sends one create with the components in order and publish, then opens the live screen", () => {
		const page = statusPage()
		const s = named(entered([httpMonitor(), downMonitor(), heartbeatMonitor()])).send(
			Msg.ClickedSubmit({ mode: "publish" }),
		)
		expect(argsOf(s, "statusPageBuilder/CreatePage")).toMatchObject({
			mode: "publish",
			payload: {
				name: "Acme Status",
				slug: "acme-status",
				theme: { preset: "default", appearance: "auto" },
				components: [
					{ name: "checkout-api", monitor_id: httpMonitor().id },
					{ name: "payments-api", monitor_id: downMonitor().id },
				],
				publish: true,
			},
		})
		// A second click while the create runs sends nothing.
		s.keepPending(CreateBuilderPage).send(Msg.ClickedSubmit({ mode: "publish" }))
		expect(Arr.filter(pendingNames(s), (name) => name === "statusPageBuilder/CreatePage")).toHaveLength(1)
		s.resolve(CreateBuilderPage, Msg.SucceededCreate({ mode: "publish", page }))
		expect(argsOf(s, "app/Navigate")).toEqual({ url: statusPageHref(page.id, "live"), isReplace: true })
		s.resolve(TrackPageCreated, Component.noop).resolve(Navigate, Component.noop)
	})

	it("Save as draft sends publish false and opens the page, which shows it is a draft", () => {
		const page = statusPage({ draft: true, published_at: null })
		const s = named(entered([httpMonitor()])).send(Msg.ClickedSubmit({ mode: "draft" }))
		expect(argsOf(s, "statusPageBuilder/CreatePage")).toMatchObject({ payload: { publish: false } })
		s.resolve(CreateBuilderPage, Msg.SucceededCreate({ mode: "draft", page }))
		expect(argsOf(s, "app/Navigate")).toMatchObject({
			url: statusPageHref(page.id),
			toast: { title: "Saved as a draft" },
		})
		s.resolve(TrackPageCreated, Component.noop).resolve(Navigate, Component.noop)
	})

	it("edits ask for a preview once they pause; an older wait or answer is dropped", () => {
		const s = entered([httpMonitor()])
			.send(Msg.ChangedName({ value: "A" }))
			.send(Msg.ChangedName({ value: "Ac" }))
		// The newer edit's wait replaced the older one.
		expect(Arr.filter(pendingNames(s), (name) => name === "statusPageBuilder/WaitPreview")).toHaveLength(
			1,
		)
		const generation = s.model.previewGeneration
		s.send(Msg.ElapsedPreviewDebounce({ generation: generation - 1 }))
		expect(pendingNames(s)).not.toContain("statusPageBuilder/Preview")
		s.send(Msg.ElapsedPreviewDebounce({ generation }))
		expect(argsOf(s, "statusPageBuilder/Preview")).toMatchObject({
			generation,
			draft: { name: "Ac", components: [{ monitor_id: httpMonitor().id }] },
		})
		expect(s.model.isPreviewLoading).toBe(true)
		const newest = { ...toLoadFailure(new Error("newest")), message: "newest" }
		s.resolve(FetchBuilderPreview, Msg.FailedFetchPreview({ generation, failure: newest }))
		expect(s.model.isPreviewLoading).toBe(false)
		// An answer older than the one shown is dropped.
		s.send(
			Msg.FailedFetchPreview({
				generation: generation - 1,
				failure: toLoadFailure(new Error("older")),
			}),
		)
		expect(s.model.previewFailure?.message).toBe("newest")
	})
})

describe("status page builder: product events", () => {
	it("a created status page is status_page_created; a failed create is not", () => {
		const created = named(entered([httpMonitor()]))
			.send(Msg.ClickedSubmit({ mode: "draft" }))
			.resolve(CreateBuilderPage, Msg.SucceededCreate({ mode: "draft", page: statusPage() }))
		expect(pendingNames(created)).toContain("statusPageBuilder/TrackCreated")
		created.resolve(TrackPageCreated, Component.noop).resolve(Navigate, Component.noop)
		const failed = named(entered([httpMonitor()]))
			.send(Msg.ClickedSubmit({ mode: "draft" }))
			.resolve(
				CreateBuilderPage,
				Msg.FailedCreate({ mode: "draft", failure: toLoadFailure(new Error("boom")) }),
			)
		expect(pendingNames(failed)).not.toContain("statusPageBuilder/TrackCreated")
	})
})
