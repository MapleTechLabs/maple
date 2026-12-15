// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/services`, as the Foldkit `services/list` scene tests drove it: its reads, the rail, the table,
// the row keys, the sparkline hover, the commit lookups and the copy badge.
import { Component } from "effect/ui"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { formatErrorRate, formatThroughput } from "@maple/ui/lib/format"
import * as Chart from "@maple/views/charts/chart"
import { hoveredPointLabel } from "@maple/views/charts/sparkline"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { AppRoute, hrefOf } from "../../route"
import type { ServicesSearch } from "../../route/search"
import { Navigate, PinNamespace } from "../../app-requests"
import { BaselineArgs, GetServicesFacets, GetServicesOverview, OverviewArgs } from "../../queries/services"
import { fleetDeployment } from "../../lab/deployments-fixture"
import { servicesListPageSpec } from "./index"
import type { ServiceRow, ServicesFacets, Sparklines } from "./list-data"
import { RICH_ROWS, SERVICES_NOW, SERVICES_WINDOW, serviceRow } from "./list-fixture-data"
import { servicesListFixtureProps } from "./list-fixtures"
import { initFilterSections, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { MountServicesTable } from "./ListView"
import {
	CompleteServicesReloadSpin,
	CopyServicesCommitSha,
	RefreshServices,
	RefreshServicesAnomalies,
	ServicesListMessage as Msg,
} from "./list-messages"
import { overviewInput, ServicesListPageNoDeps, type ServicesListModel } from "./ServicesListPage"
import { overlayTriggerId, rowIdOf, tableLinkClick } from "./list-derive"
import { Tooltip } from "@maple/views/kit/Tooltip"
import * as TooltipState from "@maple/views/kit/tooltip.helpers"

type Search = typeof ServicesSearch.Type

const THREE_HOURS = 3 * 60 * 60_000

/** The services table's text. */
const tableText = (s: { get: (locator: Locator.Locator) => Locator.Node }): string =>
	Locator.textOf(s.get(HtmlLocator.role("table", { name: "Services" })))

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const LATER = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:05:00" }
const PRODUCTION: ServicesFacets = {
	environments: [{ name: "production", count: 10 }],
	namespaces: [],
	commitShas: [],
}

const facetsResponse = (facets: ServicesFacets) => ({ data: { ...facets, services: [] } })

/** `/services` on `search`, its window resolved, as a story (no view): every other read is left to the test. */
const entered = (search: Search = {}, pinnedNamespace: string | null = null) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ServicesListPageNoDeps,
			servicesListFixtureProps("org_acme", search, pinnedNamespace),
		)
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { window: SERVICES_WINDOW, nowMs: SERVICES_NOW })
		s.keepPending("presence").keepPending("baseline").keepPending("chartRuntime")
		Arr.forEach(
			["overview", "sparklines", "facets", "anomalies", "incidents", "themeColors"] as const,
			(name) => {
				s.keepPending(name)
			},
		)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

/** Everything the table blocks on has loaded, with `rows` and the given sparkline series (none by default). */
const loaded = (
	s: Steps,
	rows: ReadonlyArray<ServiceRow>,
	sparklines: Sparklines = {},
	facets = PRODUCTION,
) => {
	s.loaded("overview", rows)
		.loaded("sparklines", sparklines)
		.loaded("anomalies", [])
		.loaded("facets", facetsResponse(facets))
		.loaded("incidents", { _tag: "Rows", rows: [] })
		.loaded("themeColors", {})
	return s
}

/** The page's Model as entry leaves it, with `patch` over it. */
const modelWith = (patch: Partial<typeof ENTRY>) => ({ ...ENTRY, ...patch })
const ENTRY: ServicesListModel = {
	routeHref: "/services",
	visit: 0,
	refreshVersion: 0,
	isReloading: false,
	focusedIndex: null,
	hoveredSparkline: null,
	filterSections: initFilterSections(),
}

/**
 * `/services` drawn on `search` with `rows`: the chart library left unloaded, so the rows draw
 * their sparkline slots empty (no sparkline Mounts), and the table's link Mount acknowledged.
 */
const drawn = (
	rows: ReadonlyArray<ServiceRow>,
	options: Readonly<{
		sparklines?: Sparklines
		facets?: ServicesFacets
		isHealthUnknown?: boolean
		canReadDeployments?: boolean
		/** The page's Model before its reads land: a focused row, a hovered sparkline. */
		model?: Partial<typeof ENTRY>
	}> = {},
) =>
	Effect.gen(function* () {
		const base = servicesListFixtureProps("org_acme", {})
		const s = yield* HtmlScene.make(ServicesListPageNoDeps, {
			...base,
			context: { ...base.context, canReadDeployments: options.canReadDeployments ?? false },
		})
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		if (options.model !== undefined) s.given(modelWith(options.model))
		s.loaded("window", { window: SERVICES_WINDOW, nowMs: SERVICES_NOW })
		s.keepPending("presence").keepPending("baseline")
		s.loadFailed("chartRuntime", toLoadFailure("not in tests"))
		if (options.isHealthUnknown === true)
			s.loaded("overview", rows)
				.loaded("sparklines", options.sparklines ?? {})
				.loadFailed("anomalies", toLoadFailure("boom"))
				.loaded("incidents", { _tag: "Unavailable" })
				.loaded("facets", facetsResponse(options.facets ?? PRODUCTION))
				.loaded("themeColors", {})
		else
			s.loaded("overview", rows)
				.loaded("sparklines", options.sparklines ?? {})
				.loaded("anomalies", [])
				.loaded("facets", facetsResponse(options.facets ?? PRODUCTION))
				.loaded("incidents", { _tag: "Rows", rows: [] })
				.loaded("themeColors", {})
		s.expectMount(MountServicesTable())
		return s
	})

type Drawn = Effect.Success<ReturnType<typeof drawn>>

/** A query's current args, read as `schema`; `undefined` while it is disabled. */
const argsOf = <A>(s: Steps | Drawn, name: string, schema: Schema.Decoder<A>): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The navigations the page asked for, URLs decoded, toasts kept. */
const navigations = (s: Steps | Drawn) =>
	Arr.flatMap(s.pending, (pending) => {
		const args = pending.command.args
		return pending.command.name === Navigate.key &&
			typeof args === "object" &&
			args !== null &&
			"url" in args
			? [{ ...args, url: decodeURIComponent(String(args.url)) }]
			: []
	})

const CommitArgs = Schema.Struct({ orgId: Schema.String, key: Schema.String, shas: Schema.String })
const WindowArgs = Schema.Struct({
	preset: Schema.String,
	refreshVersion: Schema.Number,
	visit: Schema.Number,
})

describe("services list reads", () => {
	it("entry asks the overview, sparklines, facets, baseline and anomalies for the resolved window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					const overview = argsOf(s, "overview", OverviewArgs)
					assert.deepStrictEqual(overview?.input, overviewInput({}, SERVICES_WINDOW, null))
					assert.deepStrictEqual(argsOf(s, "sparklines", OverviewArgs), overview)
					assert.deepStrictEqual(argsOf(s, "baseline", BaselineArgs), {
						orgId: "org_acme",
						rangeStartTime: SERVICES_WINDOW.startTime,
						environments: undefined,
						namespaces: undefined,
					})
					assert.isTrue(Arr.some(s.queryInfo, (info) => info.name === "anomalies"))
					assert.isTrue(Arr.some(s.queryInfo, (info) => info.name === "facets"))
				}),
			),
		).resolves.toBeUndefined())

	it("the org namespace pin overrides the URL's namespace filters in the requests", () =>
		expect(
			run(
				Effect.gen(function* () {
					const input = overviewInput(
						{ namespaces: ["a"], excludedNamespaces: ["b"] },
						SERVICES_WINDOW,
						"shop",
					)
					assert.deepStrictEqual(input.namespaces, ["shop"])
					assert.isUndefined(input.excludedNamespaces)
					const s = yield* entered({ namespaces: ["a"] }, "shop")
					assert.deepStrictEqual(argsOf(s, "overview", OverviewArgs)?.input.namespaces, ["shop"])
					assert.deepStrictEqual(argsOf(s, "baseline", BaselineArgs)?.namespaces, ["shop"])
				}),
			),
		).resolves.toBeUndefined())

	it("a grouping change keeps the window; a new range or a Reload reads the window again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), [serviceRow("checkout")])
					const window = argsOf(s, "window", WindowArgs)
					s.props((props) => ({ ...props, search: { groupBy: "environment" } }))
					assert.deepStrictEqual(argsOf(s, "window", WindowArgs), window)
					s.props((props) => ({ ...props, search: { timePreset: "1h" } })).keepPending("window")
					assert.propertyVal(argsOf(s, "window", WindowArgs), "preset", "1h")
					s.send(Msg.ClickedReload()).expectExact(RefreshServices, CompleteServicesReloadSpin)
					assert.propertyVal(argsOf(s, "window", WindowArgs), "refreshVersion", 1)
					assert.isTrue(s.model.isReloading)
					s.resolve(RefreshServices, Component.noop)
					s.resolve(CompleteServicesReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.loaded("window", { window: LATER, nowMs: SERVICES_NOW })
					// The baseline reads from the window's start, which a later end leaves alone.
					Arr.forEach(["overview", "sparklines", "facets"] as const, (name) => {
						s.keepPending(name)
					})
					assert.propertyVal(argsOf(s, "overview", OverviewArgs)?.input, "endTime", LATER.endTime)
				}),
			),
		).resolves.toBeUndefined())

	it("back to the parked page re-resolves the window as entry does and reads the open anomalies again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), [serviceRow("checkout")])
					s.send(Msg.ClickedReload())
						.resolve(RefreshServices, Component.noop)
						.resolve(CompleteServicesReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
						.keepPending("window")
					s.send(Msg.Revived()).expectExact(RefreshServicesAnomalies)
					s.resolve(RefreshServicesAnomalies, Component.noop).keepPending("window")
					assert.deepStrictEqual(argsOf(s, "window", WindowArgs), {
						preset: "12h",
						refreshVersion: 0,
						visit: 1,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("link intent warms the overview, sparklines and facets under the keys the page reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const context = servicesListFixtureProps("org_acme", {}, "shop").context
					const warmed = servicesListPageSpec.preload?.(
						{ _tag: "Services", search: {} },
						{ context, media: servicesListFixtureProps("org_acme", {}).media },
						SERVICES_NOW,
					)
					const argsWarmed = (query: typeof GetServicesOverview | typeof GetServicesFacets) =>
						Arr.map(
							Arr.filter(warmed ?? [], (read) => read.query === query),
							(read) => read.args,
						)
					assert.lengthOf(warmed ?? [], 3)
					const s = yield* entered({}, "shop")
					assert.deepEqual(argsWarmed(GetServicesOverview), [argsOf(s, "overview", OverviewArgs)])
					assert.deepEqual(argsWarmed(GetServicesFacets), [
						{ orgId: "org_acme", ...SERVICES_WINDOW },
					])
				}),
			),
		).resolves.toBeUndefined())
})

describe("services list table", () => {
	it("only labels runtime kinds when the overview and deployment wiring have both settled", () =>
		expect(
			run(
				Effect.gen(function* () {
					const rows = [serviceRow("fleet-web")]
					const s = yield* drawn(rows, { canReadDeployments: true })
					const wiring = [fleetDeployment(SERVICES_NOW)]
					s.loaded("topology", wiring, { waiting: true })
					s.expect(Locator.text("Cloudflare Worker")).toBeAbsent()
					s.loaded("topology", wiring)
					s.expect(Locator.text("Cloudflare Worker")).toExist()
					s.loaded("overview", rows, { waiting: true })
					s.expect(Locator.text("Cloudflare Worker")).toBeAbsent()
					s.loaded("overview", rows)
					s.expect(Locator.text("Cloudflare Worker")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("loaded rows render grouped by environment with the footer tally", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([serviceRow("checkout"), serviceRow("cart", "staging")])
					s.expect(HtmlLocator.role("table", { name: "Services" })).toExist()
					s.expect(Locator.text("Showing 2 services")).toExist()
					s.expect(Locator.text("Couldn't load alert status")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Reload keeps the drawn rows as they were, busy, until the new answer redraws them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(RICH_ROWS)
					s.keepPending("commitSummaries")
					const shown = tableText(s)
					s.click(HtmlLocator.role("button", { name: "Reload" }))
					s.expectExact(RefreshServices, CompleteServicesReloadSpin)
					s.resolve(RefreshServices, Component.noop)
					// The window moves three hours on before the new answer is in.
					s.loaded("window", { window: LATER, nowMs: SERVICES_NOW + THREE_HOURS })
					// The kept rows stay, busy, read against the time they were answered at.
					s.expect(Locator.attr("aria-busy", "true")).toExist()
					assert.strictEqual(tableText(s), shown)
					// The new answer lands: its deploy ages are read against the new window.
					s.loaded("overview", Arr.copy(RICH_ROWS))
					assert.notStrictEqual(tableText(s), shown)
					s.loaded("sparklines", {}).loaded("facets", facetsResponse(PRODUCTION))
					s.keepPending("commitSummaries")
					s.resolve(CompleteServicesReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
				}),
			),
		).resolves.toBeUndefined())

	it("a failed alert sync and anomaly read do not hold the table on its skeleton", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([serviceRow("checkout")], { isHealthUnknown: true })
					s.expect(HtmlLocator.role("table", { name: "Services" })).toExist()
					// The table still paints, and says its health is not known.
					s.expect(Locator.text("Couldn't load alert status or anomalies")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an empty org shows a skeleton until presence is known, never the 'No services found' copy", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([])
					s.expect(Locator.text("No services found")).toBeAbsent()
					s.expect(HtmlLocator.label("Loading")).toExist()
					s.loaded("presence", { traces: { status: "absent", lastSeenMs: null } })
					s.expect(Locator.text("No services yet")).toExist()
					// The desktop table and the mobile list each draw it.
					s.expect(
						Locator.and(
							HtmlLocator.role("link", { name: "Set up tracing" }),
							Locator.attr("href", "/settings/ingestion"),
						),
					).toHaveCount(2)
				}),
			),
		).resolves.toBeUndefined())

	it("ticking an environment writes it to the URL search", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([serviceRow("checkout")])
					s.click(HtmlLocator.role("checkbox", { name: "production" }))
					expect(navigations(s)).toEqual([
						{ url: '/services?environments=["production"]', isReplace: false },
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the grouping switch writes groupBy and a row click opens the service in its environment", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), [serviceRow("checkout", "production", "shop")])
					s.send(Msg.ClickedGroupBy({ groupBy: "environment" }))
					expect(navigations(s)).toEqual([
						{ url: "/services?groupBy=environment", isReplace: false },
					])
					s.resolve(Navigate, Component.noop)
					s.send(Msg.ClickedServiceRow({ serviceName: "checkout", environment: "production" }))
					expect(navigations(s)).toEqual([
						{ url: '/services/checkout?environments=["production"]', isReplace: false },
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a column head writes the sort, and clearing filters keeps it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const drawnPage = yield* drawn([serviceRow("checkout")])
					drawnPage.click(HtmlLocator.role("button", { name: "Error rate" }))
					expect(navigations(drawnPage)).toEqual([
						{ url: "/services?sortBy=errorRate&sortDir=desc", isReplace: false },
					])
					drawnPage.resolve(Navigate, Component.noop)
					const s = loaded(
						yield* entered({ sortBy: "errorRate", sortDir: "asc", environments: ["production"] }),
						[serviceRow("checkout")],
					)
					s.send(Msg.ClickedClearAllFilters())
					expect(navigations(s)).toEqual([
						{ url: "/services?sortBy=errorRate&sortDir=asc", isReplace: false },
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a service link click navigates once, pushing history; a modified click is the browser's", () =>
		expect(
			run(
				Effect.gen(function* () {
					expect(
						tableLinkClick({ href: "/services/checkout", button: 0, hasModifier: false }),
					).toBe("Navigate")
					expect(tableLinkClick({ href: "/services/checkout", button: 0, hasModifier: true })).toBe(
						"Browser",
					)
					expect(
						tableLinkClick({ href: "/services/checkout", button: 1, hasModifier: false }),
					).toBe("Browser")
					expect(tableLinkClick({ href: null, button: 0, hasModifier: false })).toBe("Row")
					const s = loaded(yield* entered(), [serviceRow("checkout")])
					s.send(Msg.ClickedServiceLink({ url: "/services/checkout" }))
					expect(navigations(s)).toEqual([{ url: "/services/checkout", isReplace: false }])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the pin notice clears the org's namespace pin", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered({}, "shop"), [
						serviceRow("checkout", "production", "shop"),
					])
					s.send(Msg.ClickedClearNamespacePin()).expectExact(PinNamespace)
					s.resolve(PinNamespace, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("services list keys", () => {
	const scrolled = (s: Steps) => s.resolve(HtmlCommand.ScrollIntoView, { found: true })
	const focusedRow = Locator.and(Locator.tag("tr"), Locator.attr("data-focused"))
	// Below `md` the same rows draw as a list of links; it marks the same one.
	const focusedListRow = Locator.and(Locator.tag("a"), Locator.attr("data-focused"))
	// Grouped by environment, production first: checkout, then the staging cart.
	const rows = [serviceRow("cart", "staging"), serviceRow("checkout")]
	const press = (s: Steps, key: string) => s.send(Msg.PressedListKey({ key }))

	it("J and K move the focus through the rows in the table's order, and Escape clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), rows)
					assert.include(s.subscriptions, "services-list-keys:true")
					press(s, "j").expectExact(HtmlCommand.ScrollIntoView)
					scrolled(s)
					assert.strictEqual(s.model.focusedIndex, 0)
					press(s, "ArrowDown")
					scrolled(s)
					assert.strictEqual(s.model.focusedIndex, 1)
					press(s, "j")
					scrolled(s)
					assert.strictEqual(s.model.focusedIndex, 1)
					press(s, "k")
					scrolled(s)
					assert.strictEqual(s.model.focusedIndex, 0)
					press(s, "Escape").expectNone()
					assert.isNull(s.model.focusedIndex)
				}),
			),
		).resolves.toBeUndefined())

	it("the focused row is marked in the table and in the mobile list", () =>
		expect(
			run(
				Effect.gen(function* () {
					const none = yield* drawn(rows)
					none.expect(focusedRow).toBeAbsent()
					none.expect(focusedListRow).toBeAbsent()
					const first = yield* drawn(rows, { model: { focusedIndex: 0 } })
					first.expect(focusedRow).toHaveText(/checkout/)
					first.expect(focusedListRow).toHaveText(/checkout/)
					const second = yield* drawn(rows, { model: { focusedIndex: 1 } })
					second.expect(focusedRow).toHaveText(/cart/)
					second.expect(focusedListRow).toHaveText(/cart/)
				}),
			),
		).resolves.toBeUndefined())

	it("Enter opens the focused service as a click on its row does, and nothing with no focus", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), rows)
					press(s, "Enter").expectNone()
					press(s, "j")
					scrolled(s)
					press(s, "Enter").expectExact(Navigate)
					expect(navigations(s)).toEqual([
						{ url: '/services/checkout?environments=["production"]', isReplace: false },
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a new filter starts the focus over", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), rows)
					press(s, "j")
					scrolled(s)
					const search = { environments: ["staging"] }
					s.props((props) => ({ ...props, search }))
					Arr.forEach(["overview", "sparklines", "baseline"] as const, (name) => {
						s.keepPending(name)
					})
					const href = hrefOf(AppRoute.Services({ search }))
					s.subscription(`services-route:${JSON.stringify(href)}`, Msg.ReadRoute({ href }))
					assert.isNull(s.model.focusedIndex)
				}),
			),
		).resolves.toBeUndefined())
})

describe("services list sparkline hover", () => {
	const BUCKETS = ["2026-10-01 00:00:00", "2026-10-01 01:00:00", "2026-10-01 02:00:00"]
	const series = { buckets: BUCKETS, throughput: [0.5, 2, 1], errorRate: [0, 0.25, 0] }
	/** The pointer on point 1 of a row's sparkline, as its Mount reports it. */
	const hover = (slotId: string) =>
		Msg.GotSparkline({ slotId, message: Chart.Message.ChangedChartFocus({ maybeKey: Option.some("1") }) })
	const hoveredTime = Option.getOrThrow(hoveredPointLabel(BUCKETS, 1, "UTC"))
	const SLOT = "/production/checkout--production"
	const hovered = (slotId: string) => ({ hoveredSparkline: { slotId, index: 1 } })

	it("a hover is the point under the pointer, and leaving that sparkline clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = loaded(yield* entered(), [serviceRow("checkout")], { checkout: series })
					s.send(hover(`thr-${SLOT}`))
					assert.deepStrictEqual(s.model.hoveredSparkline, { slotId: `thr-${SLOT}`, index: 1 })
					// Leaving another sparkline keeps it.
					s.send(
						Msg.GotSparkline({
							slotId: `err-${SLOT}`,
							message: Chart.Message.ChangedChartFocus({ maybeKey: Option.none() }),
						}),
					)
					assert.deepStrictEqual(s.model.hoveredSparkline, { slotId: `thr-${SLOT}`, index: 1 })
					s.send(
						Msg.GotSparkline({
							slotId: `thr-${SLOT}`,
							message: Chart.Message.ChangedChartFocus({ maybeKey: Option.none() }),
						}),
					)
					assert.isNull(s.model.hoveredSparkline)
				}),
			),
		).resolves.toBeUndefined())

	it("moving the hover to another row puts the first row's own value back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						[
							serviceRow("checkout", "production", "", { throughput: 7 }),
							serviceRow("payments", "production", "", { throughput: 9 }),
						],
						{ sparklines: { checkout: series, payments: series }, model: hovered(`thr-${SLOT}`) },
					)
					// Rows in order, each cell's shown throughput right after its error-rate digit strip.
					const shown = (checkout: number, payments: number) =>
						new RegExp(
							`checkout.*%${formatThroughput(checkout, "/s")}.*payments.*%${formatThroughput(payments, "/s")}`,
						)
					expect(tableText(s)).toMatch(shown(2, 9))
					s.given(modelWith(hovered("thr-/production/payments--production")))
					s.keepPending("presence").keepPending("baseline").expectMount(MountServicesTable())
					expect(tableText(s)).toMatch(shown(7, 2))
				}),
			),
		).resolves.toBeUndefined())

	it("opening a row's tooltip marks that row's trigger open, though nothing else about the row changed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([serviceRow("unknown_service:node"), serviceRow("checkout")])
					const trigger = Locator.attr(
						"id",
						overlayTriggerId("unnamed", rowIdOf(serviceRow("unknown_service:node"))),
					)
					s.expect(trigger).toHaveAttribute("data-popup-open", false)
					s.givenChild(Tooltip, "services-unnamed-tooltip", {
						...TooltipState.init("services-unnamed-tooltip", { side: "bottom" }),
						isOpen: true,
						isShowing: true,
						triggerId: overlayTriggerId("unnamed", rowIdOf(serviceRow("unknown_service:node"))),
					})
					s.expect(trigger).toHaveAttribute("data-popup-open", "")
				}),
			),
		).resolves.toBeUndefined())

	it("a service's only row shows the hovered point's throughput, error rate and time", () =>
		expect(
			run(
				Effect.gen(function* () {
					const thr = yield* drawn([serviceRow("checkout")], {
						sparklines: { checkout: series },
						model: hovered(`thr-${SLOT}`),
					})
					thr.expect(Locator.text(formatThroughput(2, "/s"))).toExist()
					thr.expect(Locator.text(hoveredTime)).toExist()
					const err = yield* drawn([serviceRow("checkout")], {
						sparklines: { checkout: series },
						model: hovered(`err-${SLOT}`),
					})
					err.expect(Locator.text(formatErrorRate(0.25))).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a service listed in two environments keeps each row's own throughput", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						[
							serviceRow("checkout", "production", "", { throughput: 7 }),
							serviceRow("checkout", "staging"),
						],
						{ sparklines: { checkout: series }, model: hovered(`thr-${SLOT}`) },
					)
					s.expect(Locator.text(formatThroughput(7, "/s"))).toExist()
					s.expect(Locator.text(formatThroughput(2, "/s"))).toBeAbsent()
					s.expect(Locator.text(hoveredTime)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a sampled row keeps its weighted error rate", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						[serviceRow("checkout", "production", "", { hasSampling: true, errorRate: 0.01 })],
						{
							sparklines: { checkout: series },
							model: hovered(`err-${SLOT}`),
						},
					)
					s.expect(Locator.text(formatErrorRate(0.01))).toExist()
					s.expect(Locator.text(formatErrorRate(0.25))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

describe("services list commits", () => {
	const OLDER = Str.repeat(40)("a")
	const NEWER = Str.repeat(40)("b")
	const UNRESOLVED = Str.repeat(40)("c")

	it("the release facet names deploy commits by subject, newest first, from the table's lookup", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([serviceRow("checkout")], {
						facets: {
							...PRODUCTION,
							commitShas: [
								{ name: UNRESOLVED, count: 900 },
								{ name: OLDER, count: 500 },
								{ name: NEWER, count: 100 },
							],
						},
					})
					assert.propertyVal(
						argsOf(s, "commitSummaries", CommitArgs),
						"shas",
						`${UNRESOLVED},${OLDER},${NEWER}`,
					)
					s.loaded("commitSummaries", {
						[OLDER]: { provider: "github", subject: "fix: retry checkout", committedAt: 1000 },
						[NEWER]: { provider: "github", subject: "feat: express pay", committedAt: 2000 },
					})
					s.expect(Locator.text("Release")).toExist()
					s.expect(HtmlLocator.role("checkbox", { name: "feat: express pay" })).toExist()
					s.expect(HtmlLocator.role("checkbox", { name: "fix: retry checkout" })).toExist()
					s.expect(HtmlLocator.role("checkbox", { name: "ccccccc" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("rows that land before the facets wait for them, then send one lookup with both", () =>
		expect(
			run(
				Effect.gen(function* () {
					const deploySha = Str.repeat(40)("d")
					const facetSha = Str.repeat(40)("e")
					const s = yield* entered()
					s.loaded("overview", [
						serviceRow("checkout", "production", "", {
							commits: [
								{
									commitSha: deploySha,
									spanCount: 100,
									percentage: 100,
									errorCount: 0,
									firstSeen: "2026-10-01 08:00:00",
								},
							],
						}),
					])
						.loaded("sparklines", {})
						.loaded("anomalies", [])
						.loaded("incidents", { _tag: "Rows", rows: [] })
					assert.isUndefined(argsOf(s, "commitSummaries", CommitArgs))
					s.loaded(
						"facets",
						facetsResponse({
							environments: [],
							namespaces: [],
							commitShas: [{ name: facetSha, count: 5 }],
						}),
					).keepPending("commitSummaries")
					assert.propertyVal(
						argsOf(s, "commitSummaries", CommitArgs),
						"shas",
						`${deploySha},${facetSha}`,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("copying the sha writes the clipboard, then opens the row with the write's toast", () =>
		expect(
			run(
				Effect.gen(function* () {
					const url = '/services/storefront?environments=["production"]'
					const s = loaded(yield* entered(), [serviceRow("storefront")])
					s.send(
						Msg.ClickedCopyCommitSha({
							sha: OLDER,
							serviceName: "storefront",
							environment: "production",
						}),
					).expectExact(CopyServicesCommitSha)
					expect(navigations(s)).toEqual([])
					s.resolve(
						CopyServicesCommitSha,
						Msg.CompletedCopyCommitSha({ rowUrl: encodeURI(url), isCopied: true }),
					)
					expect(navigations(s)).toMatchObject([
						{ url, toast: { type: "success", title: "commit SHA copied" } },
					])
					s.resolve(Navigate, Component.noop)
					s.send(Msg.CompletedCopyCommitSha({ rowUrl: url, isCopied: false }))
					expect(navigations(s)).toMatchObject([
						{ url, toast: { type: "error", title: "Couldn't copy commit sha" } },
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
