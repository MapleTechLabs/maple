// `/services`, as the Foldkit `services/list` scene tests drove it: its reads, the rail, the table,
// the row keys, the sparkline hover, the commit lookups and the copy badge.
import { Component } from "effect/ui"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"

import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, DateTime, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"

import type { ServicesSearch } from "../../route/search"
import { PinNamespace } from "../../app-requests"
import { BaselineArgs, OverviewArgs } from "../../queries/services"

import type { ServiceRow, ServicesFacets, Sparklines } from "./list-data"
import { deployInfo } from "./list-derive"
import { RICH_ROWS, SHA_EXPRESS, SERVICES_NOW, SERVICES_WINDOW, serviceRow } from "./list-fixture-data"
import { servicesListFixtureProps } from "./list-fixtures"
import { initFilterSections, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { MountServicesTable } from "./ListView"
import { CompleteServicesReloadSpin, RefreshServices, ServicesListMessage as Msg } from "./list-messages"
import { overviewInput, ServicesListPageNoDeps, type ServicesListModel } from "./ServicesListPage"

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
		search?: Search
		anomalies?: ReadonlyArray<V2AnomalyServiceCount>
		/** The page's Model before its reads land: a focused row, a hovered sparkline. */
		model?: Partial<typeof ENTRY>
	}> = {},
) =>
	Effect.gen(function* () {
		const base = servicesListFixtureProps("org_acme", options.search ?? {})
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
				.loaded("anomalies", options.anomalies ?? [])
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

describe("services list deploys", () => {
	it("a rollout shows the share of the commit the cell names, not of the one it replaces", () => {
		const info = deployInfo(
			Arr.flatMap(RICH_ROWS, (row) => (row.serviceName === "cart-api" ? row.commits : [])),
		)
		expect(info?.sha).toBe(SHA_EXPRESS)
		expect(info?.rollout?.percentage).toBe(30)
		expect(Arr.map(info?.rollout?.others ?? [], (commit) => commit.percentage)).toEqual([70])
	})
})

describe("services list reads", () => {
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
})

it("services list table", async () => {
	// Reload keeps the drawn rows as they were, busy, until the new answer redraws them
	await expect(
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
	).resolves.toBeUndefined()

	// an empty org shows a skeleton until presence is known, never the 'No services found' copy
	await expect(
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
	).resolves.toBeUndefined()

	// the pin notice clears the org's namespace pin
	await expect(
		run(
			Effect.gen(function* () {
				const s = loaded(yield* entered({}, "shop"), [serviceRow("checkout", "production", "shop")])
				s.send(Msg.ClickedClearNamespacePin()).expectExact(PinNamespace)
				s.resolve(PinNamespace, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("the count follows the health filter when the window holds more services than one read", async () => {
	const rows = Arr.makeBy(500, (index) => serviceRow(`service-${index}`))
	const anomalies: ReadonlyArray<V2AnomalyServiceCount> = [
		{
			object: "anomaly_service_count",
			service_name: "service-7",
			deployment_env: "production",
			signal_type: "error_rate",
			severity: "critical",
			incident_count: 1,
			last_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(SERVICES_NOW)),
		},
	]
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(rows, { search: { health: "unhealthy" }, anomalies })
				s.expect(Locator.text("1 of the first 500 services", { exact: false })).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

describe("services list keys", () => {
	const scrolled = (s: Steps) => s.resolve(HtmlCommand.ScrollIntoView, { found: true })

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
})
