import { AlertDestinationDocument } from "@maple/domain/http"
import type {
	V2SmartAlertsSettings,
	V2SmartAlertsShadow,
	V2SmartAlertsShadowDecision,
} from "@maple/domain/http/v2"
import { SMART_ALERTS_MAX_DESTINATIONS } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { DestinationDialogNoDeps } from "../../../kit/destination-dialog/DestinationDialog"
import { DestinationDialogEvents } from "../../../kit/destination-dialog/messages"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast, toast } from "../../../app-requests"
import {
	decisionPage,
	SHADOW_WAITING,
	SHADOW_WARMING_UP,
	shadowScoring,
	SMART_ALERTS_DESTINATIONS,
	SMART_ALERTS_NEXT_CURSOR,
	SMART_ALERTS_NO_SETTINGS,
	SMART_ALERTS_NOW,
	SMART_ALERTS_OLDER_ROWS,
	SMART_ALERTS_SETTINGS,
	smartAlertsDestination,
	smartAlertsRows,
} from "../../../lab/smart-alerts-fixture"
import { RefreshSmartAlerts, SaveSmartAlertsSettings } from "../../../queries/smart-alerts"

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
		(s) => s.keepPending("settings").keepPending("destinations").keepPending("incidents"),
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
	s.expectMount(DrawDitherField())
	s.loaded("pages", pageArgs(), decisionPage(rows, nextCursor))
}

const table = HtmlLocator.role("table", { name: "Maple AI Alerts decisions" })

const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

it("distinguishes sent and unsent critical alerts in the decision log", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				given(s, shadowScoring(ROWS), ROWS)
				s.expect(Locator.inside(table, Locator.text("Critical · sent"))).toHaveCount(1)
				s.expect(Locator.inside(table, Locator.text("Critical · unsent"))).toHaveCount(1)
			}),
		),
	).resolves.toBeUndefined()
})

it("shows the signal, hold reason and evidence together", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const row = {
					...Option.getOrThrow(Arr.head(ROWS)),
					decision: "held" as const,
					reason: "daily_limit",
					evidence: {
						signal: "errors",
						metric: "error rate",
						unit: "ratio" as const,
						value: 1,
						baseline: 0,
						sample_count: 3,
						window_minutes: 1,
						target: "GET /cart",
					},
				}
				given(s, shadowScoring([row]), [row])
				s.expect(Locator.text("Errors · daily limit")).toExist()
				s.expect(Locator.text("Error rate 100% · baseline 0% · GET /cart · 1m · 3 samples")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("asks an org without a paid plan for a card, where its status would read as a fault", async () => {
	const props = smartAlertsFixtureProps(ORG)
	await expect(
		run(
			Effect.gen(function* () {
				const gated = yield* HtmlScene.make(seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }), {
					...props,
					context: { ...props.context, aiCardGate: "trial" as const },
				})
				gated.keepPending("settings").keepPending("destinations").keepPending("incidents")
				gated.loaded("status", SHADOW_WAITING)
				gated.loaded("pages", pageArgs(), decisionPage([]))
				gated.expect(Locator.text("Add a card to turn on Maple AI")).toExist()
				gated.expect(HtmlLocator.role("link", { name: "Add card" })).toExist()
				gated.expect(Locator.text("Waiting for first report")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("smart alerts", async () => {
	// says why nothing is stored while the worker waits, warms up or scores a quiet org
	await expect(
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
				warming.expect(Locator.text("Decisions start after 120 minutes of calibration.")).toExist()

				const quiet = yield* entered()
				given(quiet, shadowScoring([]), [])
				quiet.expect(Locator.text("No decisions yet")).toExist()
				quiet.expect(Locator.text("A quiet service produces none.")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a later page that failed stops the list there, even when the page after it was read
	await expect(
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
	).resolves.toBeUndefined()

	// entry reads the clock; a live tick reads again; a cursor is asked for once, under its filter
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(SmartAlertsPageNoDeps, smartAlertsFixtureProps(ORG))
				s.expectExact(ReadSmartAlertsClock).resolve(
					ReadSmartAlertsClock,
					SmartAlertsMessage.ReadClock({ nowMs: SMART_ALERTS_NOW }),
				)
				s.keepPending("status").keepPending("pages")
				s.keepPending("settings").keepPending("destinations").keepPending("incidents")
				s.send(SmartAlertsMessage.TickedLive({ nowMs: SMART_ALERTS_NOW + 60_000 })).expectExact(
					RefreshSmartAlerts.make({}),
				)
				s.resolve(RefreshSmartAlerts, Component.noop)
				expect(s.model.nowMs).toBe(SMART_ALERTS_NOW + 60_000)
				s.send(SmartAlertsMessage.ClickedLoadMore({ cursor: SMART_ALERTS_NEXT_CURSOR })).keepPending(
					"pages",
				)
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
				filtered.keepPending("settings").keepPending("destinations").keepPending("incidents")
				expect(
					Option.getOrUndefined(Arr.findFirst(filtered.queryInfo, (info) => info.name === "pages"))
						?.args,
				).toEqual([pageArgs("held")])
			}),
		),
	).resolves.toBeUndefined()
})

const PAGERDUTY = smartAlertsDestination("PagerDuty Platform on-call")

const PLATFORM = smartAlertsDestination("#platform-alerts")
const EMAIL = smartAlertsDestination("platform-oncall")
const LEGACY = smartAlertsDestination("Legacy ops webhook")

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
		s.loaded("incidents", { _tag: "Rows", rows: [] })
		if (options.grants !== undefined) s.loaded("grants", options.grants)
		return s
	})

const list = (name: string) => HtmlLocator.role("region", { name })
/** A destination picked in a row's "Add destination" menu. */
const pick = (s: Scene, row: SettingsRow, destination: AlertDestinationDocument) =>
	s.childEmit(Menu, addMenuIdOf(row), MenuEvents.SelectedItem({ value: destination.id }))
const savedToast = toast("success", "Maple AI Alerts destinations saved")
const NOTHING_SENT = Locator.text("No destination set. Decisions are recorded and nothing is sent.")

describe("smart alerts destinations", () => {
	it("add and remove, then Save sends both lists once and the form follows what was stored", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured()
					pick(s, "warnings", EMAIL)
					s.click(button("Stop sending critical alerts to #incidents"))
					s.expect(Locator.text("Unsaved changes")).toExist()
					s.expect(list("Critical destinations")).toHaveText(/^((?!#incidents).)*$/)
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
		).resolves.toBeUndefined()

		// a viewer without alerts:manage reads the destinations and gets no control
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* configured({ grants: Policy.grantsOf(["org:analyst"]) })
					s.expect(list("Critical destinations")).toHaveText(
						/PagerDuty Platform on-call.*#incidents/,
					)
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
					waiting.loaded("incidents", { _tag: "Rows", rows: [] })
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
					unread.loaded("incidents", { _tag: "Rows", rows: [] })
					unread.loaded("grants", null)
					unread.expect(button("Stop sending critical alerts to #incidents")).toExist()
					unread.expect(Locator.text(Policy.denialFor("alerts:manage").message)).toHaveCount(0)

					const engineer = yield* configured({ grants: Policy.grantsOf(["org:engineer"]) })
					engineer.expect(button("Stop sending critical alerts to #incidents")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// an org with no destination opens the inline destination dialog and auto-wires it on create
		await expect(
			run(
				Effect.gen(function* () {
					const none = yield* configured({ settings: SMART_ALERTS_NO_SETTINGS, destinations: [] })
					none.expect(Locator.text("No destinations yet")).toExist()
					none.expect(HtmlLocator.role("link", { name: "Routing settings" })).toHaveAttribute(
						"href",
						routingTabHref(),
					)
					none.expect(button(/^Add destination/)).toHaveCount(0)
					none.expect(NOTHING_SENT).toExist()
					none.click(button("Add a destination"))
					none.childEmit(
						DestinationDialogNoDeps,
						"smart-alerts-destination-dialog-1",
						DestinationDialogEvents.Created({ id: PAGERDUTY.id }),
					).expectExact(
						SaveSmartAlertsSettings.make({
							orgId: ORG,
							params: {
								page_destination_ids: [PAGERDUTY.id],
								warning_destination_ids: [PAGERDUTY.id],
							},
						}),
					)
					none.resolve(
						SaveSmartAlertsSettings,
						SmartAlertsMessage.SavedSettings({
							settings: {
								object: "smart_alerts_settings",
								page_destination_ids: [PAGERDUTY.id],
								warning_destination_ids: [PAGERDUTY.id],
								updated_at: null,
							},
						}),
					).expectExact(savedToast)
					none.resolve(ShowToast, Component.noop)

					const unset = yield* configured({ settings: SMART_ALERTS_NO_SETTINGS })
					// Each row says it for itself, so the line under the card is not repeated.
					unset.expect(NOTHING_SENT).toHaveCount(0)
					unset
						.expect(Locator.text("No destination. Critical alerts are recorded and not sent."))
						.toExist()
					pick(unset, "pages", PAGERDUTY)
					unset
						.expect(Locator.text("No destination. Critical alerts are recorded and not sent."))
						.toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined()
	})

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
					s.loaded("incidents", { _tag: "Rows", rows: [] })
					s.loaded("settings", {
						...SMART_ALERTS_NO_SETTINGS,
						page_destination_ids: Arr.map(
							Arr.take(many, SMART_ALERTS_MAX_DESTINATIONS),
							(destination) => destination.id,
						),
						warning_destination_ids: [LEGACY.id],
					})
					s.expect(button("Add destination for critical alerts")).toHaveCount(0)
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
})
