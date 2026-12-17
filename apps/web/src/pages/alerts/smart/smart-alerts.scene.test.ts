// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2SmartAlertsShadow, V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import {
	decisionPage,
	SHADOW_WAITING,
	SHADOW_WARMING_UP,
	shadowScoring,
	shadowStalled,
	SMART_ALERTS_NEXT_CURSOR,
	SMART_ALERTS_NOW,
	SMART_ALERTS_OLDER_ROWS,
	smartAlertsRows,
} from "../../../lab/smart-alerts-fixture"
import { RefreshSmartAlerts } from "../../../queries/smart-alerts"
import { AppRoute, hrefOf } from "../../../route"
import type { SmartAlertsSearch } from "../../../route/search"
import { seededSmartAlertsPage, smartAlertsFixtureProps } from "./fixtures"
import { SmartAlertsPageNoDeps } from "./SmartAlertsPage"
import { ReadSmartAlertsClock, SmartAlertsMessage } from "./messages"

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

/** The page on `search` with its clock read; its reads wait until a test answers them. */
const entered = (search: typeof SmartAlertsSearch.Type = {}) =>
	HtmlScene.make(seededSmartAlertsPage({ nowMs: SMART_ALERTS_NOW }), smartAlertsFixtureProps(ORG, search))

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

const table = HtmlLocator.role("table", { name: "Shadow decisions" })
const tab = (name: RegExp) => HtmlLocator.role("tab", { name })
const button = (name: string) => HtmlLocator.role("button", { name })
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
					s.expect(tab(/^Would page\s*2$/)).toExist()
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
					s.expect(Locator.text("Would have sent a low-urgency warning.")).toExist()
					s.expect(tab(/^Would warn/)).toHaveAttribute("aria-selected", "true")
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
					const s = yield* HtmlScene.make(
						seededSmartAlertsPage({
							nowMs: SMART_ALERTS_NOW,
							more: { decision: null, cursors: [SMART_ALERTS_NEXT_CURSOR, after] },
						}),
						smartAlertsFixtureProps(ORG),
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
					expect(
						Option.getOrUndefined(
							Arr.findFirst(filtered.queryInfo, (info) => info.name === "pages"),
						)?.args,
					).toEqual([pageArgs("held")])
				}),
			),
		).resolves.toBeUndefined())
})
