import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { CostSourcesResponse } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { TimeRangePicker } from "../../../kit/TimeRangePicker"
import { RetryCostReads } from "../../../queries/cost-page"
import type { Search } from "../shared/derive"
import { readArgsOf } from "./def"
import {
	breakdown,
	button,
	costProps,
	given,
	inside,
	link,
	navigated,
	run,
	source,
	sources,
	text,
	timeseries,
	totals,
	WINDOW,
} from "./scene"

const SYNCED = Schema.decodeSync(CostSourcesResponse)({ sources: [source()] }).sources

const argsAt = (search: Search) => readArgsOf(costProps(search), WINDOW, SYNCED)

const window = { generation: 0, startTime: WINDOW.startTime, endTime: WINDOW.endTime }

describe("the cost page's reads", () => {
	it("a synced source asks for the totals, the daily series and the breakdown of the window", () => {
		const reads = argsAt({})
		expect(reads?.totals).toEqual({ orgId: "org_acme", ...window })
		expect(reads?.timeseries).toEqual({
			orgId: "org_acme",
			...window,
			groupBy: "cloud_service",
			limit: 8,
		})
		expect(reads?.breakdown).toMatchObject({ groupBy: "cloud_service", sortBy: "cost" })
		// None before a source has cost to read.
		expect(readArgsOf(costProps({}), WINDOW, [])).toBeNull()
	})

	it("figures, chart and table all read under a filter; a new grouping or order re-reads only what it changes", () => {
		const filtered = argsAt({ groupBy: "region", region: ["north-1"] })
		expect(filtered?.timeseries).toMatchObject({ filters: { region: ["north-1"] } })
		expect(filtered?.totals).toEqual({ orgId: "org_acme", ...window, filters: { region: ["north-1"] } })
		expect(filtered?.breakdown).toMatchObject({ filters: { region: ["north-1"] } })
		// Picking another grouping re-reads the chart and the table, not the totals.
		const regrouped = argsAt({ groupBy: "region" })
		expect(regrouped?.totals).toEqual(argsAt({})?.totals)
		expect(regrouped?.timeseries).toMatchObject({ groupBy: "region", limit: 8 })
		expect(regrouped?.breakdown).toMatchObject({ groupBy: "region" })
		// Sorting by change re-reads the breakdown alone, in that order.
		const sorted = argsAt({ groupBy: "region", sort: "change" })
		expect([sorted?.totals, sorted?.timeseries]).toEqual([regrouped?.totals, regrouped?.timeseries])
		expect(sorted?.breakdown).toMatchObject({ sortBy: "change" })
	})

	it("populated: the figures, the change as worse when cost rose, the rows and an empty key's placeholder", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { groupBy: "region" } })
					s.expect(text("$1,200.00")).toExist()
					s.expect(text("+$200.00")).toExist()
					s.expect(text("$40.00")).toExist()
					s.expect(text("against the 30 days before")).toExist()
					s.expect(
						text("The last 2 days are not final yet. The provider can still restate them."),
					).toExist()
					s.expect(text("Lighter bars from Nov 9 are not final yet")).toExist()
					s.expect(link("north-1")).toExist()
					s.expect(text("$900.00")).toExist()
					s.expect(text("75%")).toExist()
					s.expect(text("No region")).toExist()
					s.expect(text("-$100.00")).toExist()
					s.expect(text("Synced through Nov 9")).toExist()
					s.expect(text("86 provider requests this month (USD 0.86)")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("breakdown shares match the legend across credits, small charges and a partial table", async () => {
		const series = [
			{ key: "aws", total: 60, other: false, points: [30, 30] },
			{ key: "cloudflare", total: 39.5, other: false, points: [20, 19.5] },
			{ key: "vercel", total: -20, other: false, points: [-10, -10] },
			{ key: "", total: 0.5, other: true, points: [0, 0.5] },
		]
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "provider" },
						totals: totals({ cost: 80 }),
						timeseries: { ...timeseries, series },
						breakdown: {
							...breakdown,
							rows: [
								{ key: "aws", cost: 60, previousCost: 60 },
								{ key: "vercel", cost: -20, previousCost: -20 },
								{ key: "github", cost: 0.5, previousCost: 0.5 },
							],
						},
					})
					const row = (name: RegExp) => HtmlLocator.role("row", { name })
					s.expect(inside(row(/AWS/), text("60%", true))).toExist()
					s.expect(inside(row(/GitHub/i), text("<1%", true))).toExist()
					s.expect(inside(row(/Vercel/), text("-$20.00", true))).toExist()
					s.expect(inside(row(/Vercel/), text(EMPTY_VALUE, true))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("keeps the share empty until the chart supplies spend in the breakdown currency", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					for (const chart of [null, { ...timeseries, currency: "EUR" }]) {
						const s = yield* given({ search: { groupBy: "region" }, timeseries: chart })
						const row = HtmlLocator.role("row", { name: /north-1/ })
						s.expect(inside(row, text("$900.00", true))).toExist()
						s.expect(inside(row, text(EMPTY_VALUE, true))).toExist()
						s.expect(inside(row, text("75%", true))).toBeAbsent()
					}
				}),
			),
		).resolves.toBeUndefined()
	})

	it("previewing Other dims the pinned provider and keeps folded rows visible", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					for (const preview of [
						{ activeGroup: Option.some("Other") },
						{ focusedLegend: Option.some("Other") },
					]) {
						const s = yield* given({
							search: { groupBy: "provider" },
							model: {
								chart: { ...Chart.init(), highlightedKey: Option.some("AWS"), ...preview },
							},
							timeseries: {
								...timeseries,
								series: [
									{ key: "aws", total: 900, other: false, points: [440, 460] },
									{ key: "", total: 300, other: true, points: [150, 150] },
								],
							},
							breakdown: {
								...breakdown,
								rows: [
									{ key: "aws", cost: 900, previousCost: 600 },
									{ key: "vercel", cost: 300, previousCost: 400 },
								],
							},
						})
						s.expect(HtmlLocator.role("row", { name: /AWS/ })).toHaveAttribute(
							"class",
							/opacity-50/,
						)
						s.expect(HtmlLocator.role("row", { name: /Vercel/ })).toHaveAttribute(
							"class",
							/^(?!.*opacity-50)/,
						)
					}
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window with cost in several currencies shows one and names the others; a fraction of a cent reads as zero", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "region" },
						totals: totals({ currencies: ["USD", "EUR", "GBP"] }),
					})
					s.expect(
						text("Showing USD. This window also has cost in EUR, GBP, which is not added in."),
					).toExist()
					s.expect(text("$1,200.00")).toExist()
					const credit = yield* given({
						search: { groupBy: "region" },
						totals: totals({ cost: -0.0004, previousCost: 0 }),
					})
					credit.expect(text("-$0.00")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("another billing currency is a link, and every read and the budget link follow the picked one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const mixed = yield* given({
						search: { groupBy: "region" },
						totals: totals({ currencies: ["USD", "EUR"] }),
					})
					mixed
						.expect(link("Show EUR"))
						.toHaveAttribute("href", "/cost?currency=EUR&groupBy=region")
					mixed.expect(link("Show USD")).toBeAbsent()

					const euros = yield* given({
						search: { groupBy: "region", currency: "EUR" },
						totals: totals({ currency: "EUR", currencies: ["EUR", "USD"] }),
					})
					Arr.forEach(["totals", "timeseries", "breakdown", "facets"], (name) => {
						const read = Arr.findFirst(euros.queryInfo, (info) => info.name === name)
						expect(Option.getOrThrow(read).args).toMatchObject({ currency: "EUR" })
					})
					euros.expect(text("€1,200.00")).toExist()
					euros
						.expect(link("Show USD"))
						.toHaveAttribute("href", "/cost?currency=USD&groupBy=region")
					euros.expect(link("Set budget")).toHaveAttribute("href", "/cost/budgets/new?currency=EUR")

					// A link can name a currency this window has no cost in: the page still leads out of it.
					const none = yield* given({
						search: { currency: "CHF" },
						totals: totals({ cost: 0, previousCost: 0, currency: "CHF", currencies: ["USD"] }),
					})
					none.expect(link("Show USD")).toHaveAttribute("href", "/cost?currency=USD")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a row breaks its key down by the next dimension; the chip removes the filter again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { groupBy: "region" } })
					s.expect(link("north-1")).toHaveAttribute(
						"href",
						"/cost?groupBy=cloud_service&region=%5B%22north-1%22%5D",
					)
					// The empty key filters too: its placeholder is only how it reads.
					s.expect(link("No region")).toHaveAttribute(
						"href",
						"/cost?groupBy=cloud_service&region=%5B%22%22%5D",
					)
					// Grouped by service under a region filter, a service row moves on to accounts.
					const byService = yield* given({ search: { region: ["north-1"] } })
					byService
						.expect(link("Unassigned"))
						.toHaveAttribute(
							"href",
							"/cost?groupBy=account&cloud_service=%5B%22%22%5D&region=%5B%22north-1%22%5D",
						)
					const filtered = yield* given({ search: { groupBy: "region", region: ["north-1"] } })
					// The filtered row has nothing left to add.
					filtered.expect(link("north-1")).toBeAbsent()
					filtered.click(button("Remove filter: Region is north-1")).expectExact(Navigate)
					expect(navigated(filtered)).toEqual({ groupBy: "region" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Cloudflare rows read by name and drill down like the others: an account and a provider to their services", async () => {
		const account = "1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d"
		const both = sources([
			source(),
			source({
				id: "0190f2b3-0000-7000-8000-00000000c061",
				provider: "cloudflare",
				accountId: account,
				requestsThisMonth: 0,
			}),
		])
		const rows = (keys: ReadonlyArray<string>) => ({
			...breakdown,
			rows: Arr.map(keys, (key) => ({ key, cost: 100, previousCost: 80 })),
		})
		await expect(
			run(
				Effect.gen(function* () {
					const byAccount = yield* given({
						search: { groupBy: "account" },
						sources: both,
						breakdown: rows([account, "123456789012"]),
					})
					// The account reads as what it is, and filters by its id.
					byAccount
						.expect(link(/^Cloudflare/))
						.toHaveAttribute("href", `/cost?groupBy=cloud_service&account=%5B%22${account}%22%5D`)
					byAccount.expect(link(/^AWS 123456789012/)).toExist()
					const byProvider = yield* given({
						search: { groupBy: "provider" },
						sources: both,
						breakdown: rows(["cloudflare", "aws"]),
					})
					byProvider
						.expect(link("Cloudflare"))
						.toHaveAttribute(
							"href",
							"/cost?groupBy=cloud_service&provider=%5B%22cloudflare%22%5D",
						)
					// A product under that filter moves on to regions, where Cloudflare has the one.
					const products = yield* given({
						search: { provider: ["cloudflare"] },
						sources: both,
						breakdown: rows(["Workers", "R2"]),
					})
					products
						.expect(link("Workers"))
						.toHaveAttribute(
							"href",
							"/cost?groupBy=region&cloud_service=%5B%22Workers%22%5D&provider=%5B%22cloudflare%22%5D",
						)
				}),
			),
		).resolves.toBeUndefined()
	})

	// Rows and series of another grouping are keys of another dimension: shown under the new one they
	// would take its labels and logos, so the table and chart wait on a skeleton instead.
	it("a new grouping drops the old one's rows while it loads, and a filter keeps them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { groupBy: "region" } })
					s.expect(link("north-1")).toExist()
					s.props(costProps({ groupBy: "region", region: ["north-1", "south-1"] }))
					// Another filter keeps the rows on show while the reads run.
					s.expect(text("$900.00")).toExist()
					s.props(costProps({ groupBy: "account" }))
					s.expect(text("$900.00")).toBeAbsent()
					s.expect(text("Cost by connected account")).toExist()
					s.keepPending("timeseries").keepPending("breakdown")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("picking another grouping or sorting by change moves the URL", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({})
					s.click(button("Region")).expectExact(Navigate)
					expect(navigated(s)).toEqual({ groupBy: "region" })
					const r = yield* given({ search: { groupBy: "region" } })
					r.click(button("Change")).expectExact(Navigate)
					expect(navigated(r)).toEqual({ groupBy: "region", sort: "change" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("reads that all fail show one error, and Try again asks again", async () => {
		const failure = toLoadFailure("api down")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ totals: failure, timeseries: failure, breakdown: failure })
					s.expect(text("Couldn't load cost")).toExist()
					s.expect(text("Couldn't load daily cost")).toBeAbsent()
					// The sources still answer what is connected.
					s.expect(text("123456789012")).toExist()
					s.click(button("Try again")).expectExact(RetryCostReads)
					s.resolve(RetryCostReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed sources read shows the error and reads nothing more", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: toLoadFailure("api down") })
					s.expect(text("Couldn't load cost")).toExist()
					s.expect(text("No cost source yet")).toBeAbsent()
					s.click(button("Try again")).expectExact(RetryCostReads)
					s.resolve(RetryCostReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the rows keep their currency when the totals read failed, and compare with nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "region" },
						totals: toLoadFailure("api down"),
						timeseries: null,
					})
					s.expect(text("$900.00")).toExist()
					// The totals carry the window's days: without them the period before cannot be checked.
					s.expect(text("$600.00")).toBeAbsent()
					s.expect(text("+$300.00")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a typed range of hours is refused with a toast; one of days moves the URL", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({})
					s.childEmit(TimeRangePicker, {
						_tag: "PickedRange",
						patch: { startTime: undefined, endTime: undefined, timePreset: "3h" },
					})
					s.expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Cost is read per whole day",
					})
					s.resolve(ShowToast, Component.noop)
					s.childEmit(TimeRangePicker, {
						_tag: "PickedRange",
						patch: { startTime: undefined, endTime: undefined, timePreset: "4d" },
					})
					s.expectExact(Navigate)
					expect(navigated(s)).toEqual({ timePreset: "4d" })
				}),
			),
		).resolves.toBeUndefined()
	})
})
