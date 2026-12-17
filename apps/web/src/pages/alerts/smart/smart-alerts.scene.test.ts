// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertDestinationDocument } from "@maple/domain/http"
import type {
	V2SmartAlertsSettings,
	V2SmartAlertsShadow,
	V2SmartAlertsShadowDecision,
} from "@maple/domain/http/v2"
import { SMART_ALERTS_MAX_DESTINATIONS } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ReconnectOrgCollections, ShowToast, toast } from "../../../app-requests"
import {
	decisionPage,
	SHADOW_WAITING,
	SHADOW_WARMING_UP,
	shadowScoring,
	shadowStalled,
	SMART_ALERTS_DESTINATIONS,
	SMART_ALERTS_NEXT_CURSOR,
	SMART_ALERTS_NO_SETTINGS,
	SMART_ALERTS_NOW,
	SMART_ALERTS_OLDER_ROWS,
	SMART_ALERTS_SETTINGS,
	smartAlertsDestination,
	smartAlertsDraft,
	smartAlertsRows,
	smartAlertsSettings,
} from "../../../lab/smart-alerts-fixture"
import { RefreshSmartAlerts, SaveSmartAlertsSettings } from "../../../queries/smart-alerts"
import { AppRoute, hrefOf } from "../../../route"
import type { SmartAlertsSearch } from "../../../route/search"
import { routingTabHref } from "../model/shared/escalation-chains"
import type { SettingsRow } from "../model/smart/settings"
import { seededSmartAlertsPage, type SmartAlertsSeed, smartAlertsFixtureProps } from "./fixtures"
import { SmartAlertsPageNoDeps } from "./SmartAlertsPage"
import { ReadSmartAlertsClock, SmartAlertsMessage } from "./messages"
import { addMenuIdOf } from "./view-settings"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ORG = "org_story"
const ROWS = smartAlertsRows()
const ALL = [...ROWS, ...SMART_ALERTS_OLDER_ROWS]
const DOWN = toLoadFailure(new Error("down"))

type Kind = SmartAlertsShadowDecisionKind
const pageArgs = (decision: Kind | null = null, cursor: string | null = null) => ({
	orgId: ORG,
	decision,
	cursor,
})

/** The page on `search` with its clock read; the Notifications card stays loading, the other reads wait for the test. */
const entered = (search: typeof SmartAlertsSearch.Type = {}, seed: SmartAlertsSeed = {}) =>
	Effect.map(
		HtmlScene.make(
			seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW, ...seed }),
			smartAlertsFixtureProps(ORG, search),
		),
		(s) => s.keepPending("settings").keepPending("destinations"),
	)

type Scene = Effect.Success<ReturnType<typeof entered>>

/** The status and page one of the unfiltered list, answered. */
const given = (
	s: Scene,
	shadow: V2SmartAlertsShadow,
	rows: ReadonlyArray<V2SmartAlertsShadowDecision>,
	nextCursor: string | null = null,
) => {
	s.loaded("status", shadow)
	s.loaded("pages", pageArgs(), decisionPage(rows, nextCursor))
}

const pagesArgs = (s: Scene) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "pages"))?.args

const table = HtmlLocator.role("table", { name: "Smart Alerts decisions" })
const tab = (name: RegExp) => HtmlLocator.role("tab", { name })
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const goTo = (decision: Kind | null) =>
	Navigate.make({
		url: hrefOf(AppRoute.SmartAlerts({ search: decision === null ? {} : { decision } })),
		isReplace: false,
	})

describe("smart alerts", () => {
	it("lists the stored decisions under the status, each service a link to its page", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					given(s, shadowScoring(ALL), ROWS)
					s.expect(Locator.text("Scoring")).toExist()
					s.expect(Locator.text("Scored through 2m ago")).toExist()
					s.expect(Locator.text("25.0.0-shadow.1")).toExist()
					s.expect(table).toExist()
					s.expect(HtmlLocator.role("row")).toHaveCount(26)
					s.expect(Locator.text("Severe errors, http 5xx")).toExist()
					s.expect(HtmlLocator.role("link", { name: "sessions-cache" })).toHaveAttribute(
						"href",
						hrefOf(AppRoute.Service({ serviceName: "sessions-cache", search: {} })),
					)
					s.expect(tab(/^All\s*33$/)).toExist()
					s.expect(tab(/^Pages\s*2$/)).toExist()
					s.expect(tab(/^Held\s*10$/)).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("says why nothing is stored while the worker waits, warms up or scores a quiet org", () =>
		expect(
			run(
				Effect.gen(function* () {
					const waiting = yield* entered()
					given(waiting, SHADOW_WAITING, [])
					waiting.expect(Locator.text("Waiting for first report")).toExist()
					waiting
						.expect(Locator.text("The worker has not reported for this organization yet."))
						.toExist()
					waiting.expect(table).toHaveCount(0)

					const warming = yield* entered()
					given(warming, SHADOW_WARMING_UP, [])
					warming.expect(Locator.text("Warming up")).toExist()
					warming.expect(Locator.text("84 of 120 minutes")).toExist()
					warming.expect(HtmlLocator.role("meter", { name: "Calibration" })).toExist()
					warming
						.expect(Locator.text("Decisions start after 120 minutes of calibration."))
						.toExist()

					const quiet = yield* entered()
					given(quiet, shadowScoring([]), [])
					quiet.expect(Locator.text("No decisions yet")).toExist()
					quiet.expect(Locator.text("A quiet service produces none.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a stalled worker keeps its stored rows and says when it last reported", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					given(s, shadowStalled(ALL), ROWS)
					s.expect(Locator.text("Stalled")).toExist()
					s.expect(Locator.text("Last report 47m ago")).toExist()
					s.expect(HtmlLocator.role("row")).toHaveCount(26)
				}),
			),
		).resolves.toBeUndefined())

	it("the filter in the URL is the read, and the list shows that kind", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ decision: "warn" })
					expect(pagesArgs(s)).toEqual([pageArgs("warn")])
					const warns = Arr.filter(ROWS, (row) => row.decision === "warn")
					s.loaded("status", shadowScoring(ALL))
					s.loaded("pages", pageArgs("warn"), decisionPage(warns))
					s.expect(HtmlLocator.role("row")).toHaveCount(warns.length + 1)
					s.expect(
						Locator.text(
							"A low-urgency warning. It goes to the Warnings destinations, when any are set.",
						),
					).toExist()
					s.expect(tab(/^Warnings/)).toHaveAttribute("aria-selected", "true")
					s.expect(tab(/^All/)).toHaveAttribute("aria-selected", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("a filter with nothing stored offers the whole list", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ decision: "update" })
					s.loaded("status", shadowScoring(Arr.filter(ALL, (row) => row.decision !== "update")))
					s.loaded("pages", pageArgs("update"), decisionPage([]))
					s.expect(Locator.text("No decisions match these filters")).toExist()
					s.click(button("Show all decisions")).expectExact(goTo(null))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("Load more reads the next page by its cursor and appends its rows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					given(s, shadowScoring(ALL), ROWS, SMART_ALERTS_NEXT_CURSOR)
					s.click(button("Load more"))
					expect(pagesArgs(s)).toEqual([pageArgs(), pageArgs(null, SMART_ALERTS_NEXT_CURSOR)])
					s.loaded(
						"pages",
						pageArgs(null, SMART_ALERTS_NEXT_CURSOR),
						decisionPage(SMART_ALERTS_OLDER_ROWS),
					)
					s.expect(HtmlLocator.role("row")).toHaveCount(ALL.length + 1)
					s.expect(button("Load more")).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a later page that failed stops the list there, even when the page after it was read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const after = "off_50"
					const s = yield* entered(
						{},
						{ more: { decision: null, cursors: [SMART_ALERTS_NEXT_CURSOR, after] } },
					)
					given(s, shadowScoring(ALL), ROWS, SMART_ALERTS_NEXT_CURSOR)
					s.loadFailed("pages", pageArgs(null, SMART_ALERTS_NEXT_CURSOR), DOWN)
					s.loaded("pages", pageArgs(null, after), decisionPage(SMART_ALERTS_OLDER_ROWS, "off_75"))
					// Page three's rows would sit under page one's with page two's missing between them.
					s.expect(HtmlLocator.role("row")).toHaveCount(ROWS.length + 1)
					s.expect(Locator.text("Couldn't load more decisions")).toExist()
					s.expect(button("Load more")).toHaveCount(0)
					s.click(button("Try again")).expectExact(RefreshSmartAlerts.make({}))
					s.resolve(RefreshSmartAlerts, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed read says so and reads again on Try again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loadFailed("status", DOWN)
					s.keepPending("pages")
					s.expect(Locator.text("Couldn't load Smart Alerts")).toExist()
					s.click(button("Try again")).expectExact(RefreshSmartAlerts.make({}))
					s.resolve(RefreshSmartAlerts, Component.noop)

					const rows = yield* entered()
					rows.loaded("status", shadowScoring(ALL))
					rows.loadFailed("pages", pageArgs(), DOWN)
					rows.expect(Locator.text("Scoring")).toExist()
					rows.expect(Locator.text("Couldn't load decisions")).toExist()
					rows.click(button("Try again")).expectExact(RefreshSmartAlerts.make({}))
					rows.resolve(RefreshSmartAlerts, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a filter tab navigates to its kind, and to the bare page for All or the kind shown", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }),
						smartAlertsFixtureProps(ORG, { decision: "warn" }),
					)
					s.keepPending("status").keepPending("pages")
					s.keepPending("settings").keepPending("destinations")
					s.send(SmartAlertsMessage.SelectedDecision({ value: "held" })).expectExact(goTo("held"))
					s.resolve(Navigate, Component.noop)
					s.send(SmartAlertsMessage.SelectedDecision({ value: "all" })).expectExact(goTo(null))
					s.resolve(Navigate, Component.noop)
					s.send(SmartAlertsMessage.SelectedDecision({ value: "warn" }))
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined())

	it("entry reads the clock; a live tick reads again; a cursor is asked for once, under its filter", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SmartAlertsPageNoDeps, smartAlertsFixtureProps(ORG))
					s.expectExact(ReadSmartAlertsClock).resolve(
						ReadSmartAlertsClock,
						SmartAlertsMessage.ReadClock({ nowMs: SMART_ALERTS_NOW }),
					)
					s.keepPending("status").keepPending("pages")
					s.keepPending("settings").keepPending("destinations")
					s.send(SmartAlertsMessage.TickedLive({ nowMs: SMART_ALERTS_NOW + 60_000 })).expectExact(
						RefreshSmartAlerts.make({}),
					)
					s.resolve(RefreshSmartAlerts, Component.noop)
					expect(s.model.nowMs).toBe(SMART_ALERTS_NOW + 60_000)
					s.send(
						SmartAlertsMessage.ClickedLoadMore({ cursor: SMART_ALERTS_NEXT_CURSOR }),
					).keepPending("pages")
					s.send(SmartAlertsMessage.ClickedLoadMore({ cursor: SMART_ALERTS_NEXT_CURSOR }))
					expect(s.model.more).toEqual({ decision: null, cursors: [SMART_ALERTS_NEXT_CURSOR] })

					// A cursor kept from the unfiltered list is not read under another filter.
					const filtered = yield* Story.make(
						seededSmartAlertsPage({
							nowMs: SMART_ALERTS_NOW,
							more: { decision: null, cursors: [SMART_ALERTS_NEXT_CURSOR] },
						}),
						smartAlertsFixtureProps(ORG, { decision: "held" }),
					)
					filtered.keepPending("status").keepPending("pages")
					filtered.keepPending("settings").keepPending("destinations")
					expect(
						Option.getOrUndefined(
							Arr.findFirst(filtered.queryInfo, (info) => info.name === "pages"),
						)?.args,
					).toEqual([pageArgs("held")])
				}),
			),
		).resolves.toBeUndefined())
})

const PAGERDUTY = smartAlertsDestination("PagerDuty Platform on-call")
const INCIDENTS = smartAlertsDestination("#incidents")
const PLATFORM = smartAlertsDestination("#platform-alerts")
const EMAIL = smartAlertsDestination("platform-oncall")
const LEGACY = smartAlertsDestination("Legacy ops webhook")
const API_DOWN = "The API is down"

/** The page with its decisions and its Notifications card read: what is stored, over the org's destinations. */
const configured = (
	options: Readonly<{
		settings?: V2SmartAlertsSettings
		destinations?: ReadonlyArray<AlertDestinationDocument>
		seed?: SmartAlertsSeed
		/** The session's grants; without them the viewer holds every permission. */
		grants?: ReadonlyArray<Policy.Permission>
	}> = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW, ...options.seed }),
			smartAlertsFixtureProps(ORG, {}, options.grants !== undefined),
		)
		given(s, shadowScoring(ALL), ROWS)
		s.loaded("settings", options.settings ?? SMART_ALERTS_SETTINGS)
		s.loaded("destinations", { _tag: "Rows", rows: options.destinations ?? SMART_ALERTS_DESTINATIONS })
		if (options.grants !== undefined) s.loaded("grants", options.grants)
		return s
	})

const list = (name: string) => HtmlLocator.role("region", { name })
/** A destination picked in a row's "Add destination" menu. */
const pick = (s: Scene, row: SettingsRow, destination: AlertDestinationDocument) =>
	s.childEmit(Menu, addMenuIdOf(row), MenuEvents.SelectedItem({ value: destination.id }))
const savedToast = toast("success", "Smart Alerts destinations saved")
const NOTHING_SENT = Locator.text("No destination set. Decisions are recorded and nothing is sent.")

describe("smart alerts destinations", () => {
	it("lists what is stored per row, marks a disabled destination, and offers no Save without edits", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured()
					s.expect(HtmlLocator.role("heading", { name: "Notifications" })).toExist()
					s.expect(list("Pages destinations")).toHaveText(/PagerDuty Platform on-call.*#incidents/)
					s.expect(list("Warnings destinations")).toHaveText(
						/#platform-alerts.*Legacy ops webhook.*Disabled/,
					)
					s.expect(Locator.text("Disabled")).toHaveCount(1)
					s.expect(button("Add destination for pages")).toExist()
					s.expect(button("Save")).toHaveCount(0)
					s.expect(button("Discard")).toHaveCount(0)
					s.expect(NOTHING_SENT).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("add and remove, then Save sends both lists once and the form follows what was stored", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured()
					pick(s, "warnings", EMAIL)
					s.click(button("Stop sending pages to #incidents"))
					s.expect(Locator.text("Unsaved changes")).toExist()
					s.expect(list("Pages destinations")).toHaveText(/^((?!#incidents).)*$/)
					const params = {
						page_destination_ids: [PAGERDUTY.id],
						warning_destination_ids: [PLATFORM.id, LEGACY.id, EMAIL.id],
					}
					s.click(button("Save")).expectExact(SaveSmartAlertsSettings.make({ orgId: ORG, params }))
					s.expect(button("Save")).toHaveAttribute("aria-busy", "true")
					const saved: V2SmartAlertsSettings = {
						object: "smart_alerts_settings",
						...params,
						updated_at: null,
					}
					s.resolve(SaveSmartAlertsSettings, SmartAlertsMessage.SavedSettings({ settings: saved }))
					s.expectExact(savedToast).resolve(ShowToast, Component.noop)
					s.loaded("settings", saved)
					s.expect(button("Save")).toHaveCount(0)
					s.expect(list("Warnings destinations")).toHaveText(/platform-oncall@acme\.dev/)
				}),
			),
		).resolves.toBeUndefined())

	it("a destination can be in both rows, and one already in a row is not offered again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured()
					pick(s, "warnings", INCIDENTS)
					s.expect(list("Warnings destinations")).toHaveText(/#incidents/)
					s.expect(list("Pages destinations")).toHaveText(/#incidents/)
					// Picked twice (a stale menu), it is still listed once.
					pick(s, "warnings", INCIDENTS)
					s.expect(button("Stop sending warnings to #incidents")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("Discard restores what is stored, and an edit undone by hand is no edit", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured()
					s.click(button("Stop sending pages to #incidents"))
					s.expect(button("Stop sending pages to #incidents")).toHaveCount(0)
					s.click(button("Discard"))
					s.expect(button("Stop sending pages to #incidents")).toExist()
					s.expect(button("Save")).toHaveCount(0)

					s.click(button("Stop sending pages to #incidents"))
					s.expect(button("Save")).toExist()
					pick(s, "pages", INCIDENTS)
					s.expect(button("Save")).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed save keeps the edits, says why, and Save sends them again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured()
					s.click(button("Stop sending pages to #incidents"))
					const command = SaveSmartAlertsSettings.make({
						orgId: ORG,
						params: {
							page_destination_ids: [PAGERDUTY.id],
							warning_destination_ids: [PLATFORM.id, LEGACY.id],
						},
					})
					s.click(button("Save")).expectExact(command)
					s.resolve(
						SaveSmartAlertsSettings,
						SmartAlertsMessage.FailedSaveSettings({ error: API_DOWN }),
					)
					s.expect(HtmlLocator.role("alert")).toHaveText(
						"Couldn't save the destinations. The API is down",
					)
					s.expect(button("Stop sending pages to #incidents")).toHaveCount(0)
					s.expect(button("Save")).toHaveAttribute("aria-busy", false)
					s.click(button("Save")).expectExact(command)
					s.expect(HtmlLocator.role("alert")).toHaveCount(0)
					s.resolve(
						SaveSmartAlertsSettings,
						SmartAlertsMessage.FailedSaveSettings({ error: API_DOWN }),
					)
					s.expect(HtmlLocator.role("alert")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a viewer without alerts:manage reads the destinations and gets no control", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured({ grants: Policy.grantsOf(["org:analyst"]) })
					s.expect(list("Pages destinations")).toHaveText(/PagerDuty Platform on-call.*#incidents/)
					s.expect(button(/^Stop sending/)).toHaveCount(0)
					s.expect(button(/^Add destination/)).toHaveCount(0)
					s.expect(button("Save")).toHaveCount(0)
					s.expect(Locator.text(Policy.denialFor("alerts:manage").message)).toExist()

					// Until the grants answer nothing is offered and nothing is denied.
					const waiting = yield* HtmlScene.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }),
						smartAlertsFixtureProps(ORG, {}, true),
					)
					given(waiting, shadowScoring(ALL), ROWS)
					waiting.loaded("settings", SMART_ALERTS_SETTINGS)
					waiting.loaded("destinations", { _tag: "Rows", rows: SMART_ALERTS_DESTINATIONS })
					waiting.keepPending("grants")
					waiting.expect(button(/^Stop sending/)).toHaveCount(0)
					waiting.expect(Locator.text(Policy.denialFor("alerts:manage").message)).toHaveCount(0)

					// A session that could not be read is not a denial: the controls show and the API decides.
					const unread = yield* HtmlScene.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }),
						smartAlertsFixtureProps(ORG, {}, true),
					)
					given(unread, shadowScoring(ALL), ROWS)
					unread.loaded("settings", SMART_ALERTS_SETTINGS)
					unread.loaded("destinations", { _tag: "Rows", rows: SMART_ALERTS_DESTINATIONS })
					unread.loaded("grants", null)
					unread.expect(button("Stop sending pages to #incidents")).toExist()
					unread.expect(Locator.text(Policy.denialFor("alerts:manage").message)).toHaveCount(0)

					const engineer = yield* configured({ grants: Policy.grantsOf(["org:engineer"]) })
					engineer.expect(button("Stop sending pages to #incidents")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no destination links to where one is created; with none chosen it says nothing is sent", () =>
		expect(
			run(
				Effect.gen(function* () {
					const none = yield* configured({ settings: SMART_ALERTS_NO_SETTINGS, destinations: [] })
					none.expect(Locator.text("No destinations yet")).toExist()
					none.expect(HtmlLocator.role("link", { name: "Add a destination" })).toHaveAttribute(
						"href",
						routingTabHref(),
					)
					none.expect(button(/^Add destination/)).toHaveCount(0)
					none.expect(NOTHING_SENT).toExist()

					const unset = yield* configured({ settings: SMART_ALERTS_NO_SETTINGS })
					// Each row says it for itself, so the line under the card is not repeated.
					unset.expect(NOTHING_SENT).toHaveCount(0)
					unset.expect(Locator.text("No destination. Pages are recorded and not sent.")).toExist()
					pick(unset, "pages", PAGERDUTY)
					unset
						.expect(Locator.text("No destination. Pages are recorded and not sent."))
						.toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a row at the limit offers no more, and a stored id the org no longer lists can be removed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const many = Schema.decodeSync(Schema.Array(AlertDestinationDocument))(
						Arr.makeBy(SMART_ALERTS_MAX_DESTINATIONS + 1, (index) => ({
							...Schema.encodeSync(AlertDestinationDocument)(PAGERDUTY),
							id: `0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d${20 + index}`,
							name: `PagerDuty service ${index + 1}`,
						})),
					)
					const s = yield* HtmlScene.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }),
						smartAlertsFixtureProps(ORG),
					)
					given(s, shadowScoring(ALL), ROWS)
					s.loaded("destinations", { _tag: "Rows", rows: many })
					s.loaded("settings", {
						...SMART_ALERTS_NO_SETTINGS,
						page_destination_ids: Arr.map(
							Arr.take(many, SMART_ALERTS_MAX_DESTINATIONS),
							(destination) => destination.id,
						),
						warning_destination_ids: [LEGACY.id],
					})
					s.expect(button("Add destination for pages")).toHaveCount(0)
					s.expect(
						Locator.text(
							`${SMART_ALERTS_MAX_DESTINATIONS} destinations is the limit. Remove one to add another.`,
						),
					).toExist()
					s.expect(Locator.text("Destination unavailable")).toExist()
					s.click(button("Stop sending warnings to this unavailable destination"))
					s.expect(Locator.text("Destination unavailable")).toHaveCount(0)
					s.expect(button("Save")).toExist()

					// The org's last destination was deleted: removing it leaves an edit that can be saved.
					const last = yield* configured({
						settings: { ...SMART_ALERTS_NO_SETTINGS, warning_destination_ids: [LEGACY.id] },
						destinations: [],
					})
					last.click(button("Stop sending warnings to this unavailable destination"))
					last.expect(Locator.text("No destinations yet")).toExist()
					last.expect(button("Save")).toExist()
					last.expect(button("Discard")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the settings failing to load says so beside the decisions and reads again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }),
						smartAlertsFixtureProps(ORG),
					)
					given(s, shadowScoring(ALL), ROWS)
					s.keepPending("destinations")
					s.loadFailed("settings", DOWN)
					s.expect(Locator.text("Couldn't load the destinations")).toExist()
					s.expect(table).toExist()
					s.click(button("Try again")).expectExact(RefreshSmartAlerts.make({}))
					s.resolve(RefreshSmartAlerts, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("two webhooks on one host are told apart by their names, on the row and on its remove button", () =>
		expect(
			run(
				Effect.gen(function* () {
					const hooks = Schema.decodeSync(Schema.Array(AlertDestinationDocument))(
						Arr.map(["Billing hook", "Checkout hook"], (name, index) => ({
							...Schema.encodeSync(AlertDestinationDocument)(LEGACY),
							id: `0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d4${index}`,
							name,
							enabled: true,
							summary: "POST https://hooks.acme.dev/alert",
						})),
					)
					const s = yield* configured({
						destinations: hooks,
						settings: {
							...SMART_ALERTS_NO_SETTINGS,
							page_destination_ids: Arr.map(hooks, (hook) => hook.id),
						},
					})
					s.expect(list("Pages destinations")).toHaveText(/Billing hook/)
					s.expect(list("Pages destinations")).toHaveText(/Checkout hook/)
					s.expect(
						button("Stop sending pages to Billing hook, https://hooks.acme.dev/alert"),
					).toHaveCount(1)
					s.expect(
						button("Stop sending pages to Checkout hook, https://hooks.acme.dev/alert"),
					).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a destinations sync that gave up says so and reconnects on Try again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }),
						smartAlertsFixtureProps(ORG),
					)
					given(s, shadowScoring(ALL), ROWS)
					s.loaded("settings", SMART_ALERTS_SETTINGS)
					s.loaded("destinations", { _tag: "Unavailable" })
					s.expect(Locator.text("Couldn't load the destinations")).toExist()
					s.expect(Locator.text("Live sync is unavailable.")).toExist()
					s.expect(table).toExist()
					s.click(button("Try again")).expectExact(ReconnectOrgCollections.make({}))
					s.resolve(ReconnectOrgCollections, Component.noop)
					// The sync delivers after the reconnect: the lists take the card back.
					s.loaded("destinations", { _tag: "Rows", rows: SMART_ALERTS_DESTINATIONS })
					s.expect(Locator.text("Couldn't load the destinations")).toHaveCount(0)
					s.expect(button("Stop sending pages to #incidents")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a live tick reads again and keeps the unsaved edits over whatever is stored by then", () =>
		expect(
			run(
				Effect.gen(function* () {
					const edits = smartAlertsDraft(["PagerDuty Platform on-call"], ["#platform-alerts"])
					const s = yield* HtmlScene.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW, edits }),
						smartAlertsFixtureProps(ORG),
					)
					given(s, shadowScoring(ALL), ROWS)
					s.loaded("settings", SMART_ALERTS_SETTINGS)
					s.loaded("destinations", { _tag: "Rows", rows: SMART_ALERTS_DESTINATIONS })
					s.expect(button("Stop sending pages to #incidents")).toHaveCount(0)

					const story = yield* Story.make(
						seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW, edits }),
						smartAlertsFixtureProps(ORG),
					)
					story.keepPending("status").keepPending("pages").keepPending("destinations")
					story.loaded("settings", SMART_ALERTS_SETTINGS)
					story
						.send(SmartAlertsMessage.TickedLive({ nowMs: SMART_ALERTS_NOW + 60_000 }))
						.expectExact(RefreshSmartAlerts.make({}))
					story.resolve(RefreshSmartAlerts, Component.noop)
					// Someone else saved in the meantime: the read changes, the edits do not.
					story.loaded("settings", smartAlertsSettings(["#incidents"], []))
					expect(story.model.edits).toEqual(edits)
					expect(story.model.nowMs).toBe(SMART_ALERTS_NOW + 60_000)

					// The same in the page: the tick's read lands and the form still shows the edits.
					s.loaded("settings", smartAlertsSettings(["#incidents"], []))
					s.expect(list("Pages destinations")).toHaveText(/PagerDuty Platform on-call/)
					s.expect(button("Stop sending pages to #incidents")).toHaveCount(0)
					s.expect(button("Save")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("smart alerts sent decisions", () => {
	const row = (kind: Kind, notified: boolean): V2SmartAlertsShadowDecision => ({
		object: "smart_alerts_shadow.decision",
		minute: "2026-12-17T09:30:00.000Z",
		decision: kind,
		service_name: `${kind}-${notified ? "sent" : "unsent"}`,
		reason: "errors",
		recorded_at: "2026-12-17T09:32:07.000Z",
		notified_at: notified ? "2026-12-17T09:32:10.000Z" : null,
	})

	it("a decision that was sent reads Paged, Updated or Warned; one that was not reads what it would have done", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					const rows = [
						row("page", true),
						row("update", true),
						row("warn", true),
						row("page", false),
						row("update", false),
						row("warn", false),
						row("held", false),
					]
					given(s, shadowScoring(rows), rows)
					s.expect(table).toHaveText(
						/Paged.*page-sent.*Updated.*update-sent.*Warned.*warn-sent.*Would page.*page-unsent.*Would update.*update-unsent.*Would warn.*warn-unsent.*Held.*held-unsent/s,
					)
					s.expect(Locator.text("Paged")).toHaveCount(1)
					s.expect(Locator.text("Would page")).toHaveCount(1)
					// The filter names the kind either way.
					s.expect(tab(/^Pages\s*2$/)).toExist()
					s.expect(tab(/^Updates\s*2$/)).toExist()
					s.expect(tab(/^Warnings\s*2$/)).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
