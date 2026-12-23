import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { CostSourcesResponse } from "@maple/domain/http"
import { CostSourceId } from "@maple/primitives"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { RefreshCostAfterWrite } from "../../../queries/cost-page"
import { keyLabel, perDimension, previousPeriodOf, requestFilters, seriesLabels } from "../shared/derive"
import { CostMessage as Msg, RemoveCostSource } from "./messages"
import {
	alertDialog,
	breakdown,
	button,
	dialog,
	given,
	inside,
	keepDataReads,
	link,
	run,
	type SourceWire,
	source,
	sources,
	text,
	totals,
	WINDOW,
} from "./scene"

const checkbox = (name: string) => HtmlLocator.role("checkbox", { name })

const OPENROUTER_SOURCE = "0190f2b3-0000-7000-8000-00000000c060"
const VERCEL_SOURCE = "0190f2b3-0000-7000-8000-00000000c063"
const CLOUDFLARE_SOURCE = "0190f2b3-0000-7000-8000-00000000c064"
const PLANETSCALE_SOURCE = "0190f2b3-0000-7000-8000-00000000c065"
const id = Schema.decodeSync(CostSourceId)

const OPENROUTER = source({
	id: OPENROUTER_SOURCE,
	provider: "openrouter",
	accountId: "user_2openrouterAccount",
	requestsThisMonth: 0,
})
const CLOUDFLARE = source({
	id: CLOUDFLARE_SOURCE,
	provider: "cloudflare",
	accountId: "1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d",
	requestsThisMonth: 0,
})
const VERCEL = source({
	id: VERCEL_SOURCE,
	provider: "vercel",
	accountId: "team_1",
	accountName: "acme",
	requestsThisMonth: 0,
})
const PLANETSCALE = source({
	id: PLANETSCALE_SOURCE,
	provider: "planetscale",
	connectionRef: "0190f2b3-0000-7000-8000-00000000a065",
	accountId: "acme",
	requestsThisMonth: 0,
})

/** Facets with `resources` as the resource dimension's keys, by cost. */
const facetsWith = (resources: ReadonlyArray<string>) =>
	perDimension((dimension) =>
		dimension === "resource" ? Arr.map(resources, (key) => ({ key, cost: 40, previousCost: 30 })) : [],
	)

/** Removes the source `sourceId` from its row through the confirm, and reads the sources again. */
const removed = (s: Effect.Success<ReturnType<typeof given>>, name: string, sourceId: string) => {
	s.click(button(`Remove ${name} source`)).expectNone()
	s.click(inside(alertDialog, button("Remove source"))).expectExact(RemoveCostSource)
	s.resolve(RemoveCostSource, Msg.SucceededRemove({ sourceId: id(sourceId) })).expectExact(
		ShowToast,
		RefreshCostAfterWrite,
	)
	expect(s.pending[0]?.command.args).toMatchObject({ type: "success", title: `${name} removed` })
	s.resolve(ShowToast, Component.noop).resolve(RefreshCostAfterWrite, Component.noop)
}

describe("the cost page's rows", () => {
	it("a Cloudflare source has its token replaced or is removed, and the OpenRouter source beside it stays", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([OPENROUTER, CLOUDFLARE]) })
					s.expect(text("Cloudflare", true)).toExist()
					s.expect(text("1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d")).toExist()
					// Neither provider bills for requests.
					s.expect(text("provider requests")).toBeAbsent()
					s.expect(button("Replace Cloudflare token")).toExist()
					s.expect(button("Replace OpenRouter key")).toExist()
					// Two rows offer Remove: each one's name says whose source it removes.
					s.expect(button("Remove OpenRouter source")).toExist()
					// Both exist: the list offers neither again.
					s.click(button("Add source")).expectNone()
					s.expect(button(/^Cloudflare/)).toHaveAttribute("disabled")
					s.expect(button(/^OpenRouter/)).toHaveAttribute("disabled")
					s.expect(inside(dialog, text("Replace its token in the Sources panel"))).toExist()
					removed(s, "Cloudflare", CLOUDFLARE_SOURCE)
					s.expect(text("1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d")).toBeAbsent()
					s.expect(button("Replace Cloudflare token")).toBeAbsent()
					// The other provider's source is still listed.
					s.expect(text("user_2openrouterAccount")).toExist()
					keepDataReads(s)
				}),
			),
		).resolves.toBeUndefined()

		// a Vercel source is named by its team, bills no requests and is removed after a confirm
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([source(), VERCEL]) })
					s.expect(text("Vercel", true)).toExist()
					s.expect(text("acme", true)).toExist()
					// Request billing is AWS's: one line for the AWS source, none for Vercel.
					s.expect(text("86 provider requests this month (USD 0.86)")).toExist()
					s.expect(text(" 0 provider requests")).toBeAbsent()
					// The connection holds the token: it is replaced there, and there is no key to replace here.
					s.expect(link("Manage Vercel connection")).toHaveAttribute(
						"href",
						"/integrations?integration=vercel",
					)
					s.expect(button(/^Replace/)).toBeAbsent()
					s.click(button("Remove Vercel source")).expectNone()
					s.expect(text("Remove the Vercel source?")).toExist()
					s.expect(text("The Vercel connection stays as it is")).toExist()
					removed(s, "Vercel", VERCEL_SOURCE)
					// The cost on show included the removed team's: it leaves with the row, while the reads run.
					s.expect(text("$1,200.00")).toBeAbsent()
					// The row is gone at once, and the AWS account's stays.
					s.expect(text("acme", true)).toBeAbsent()
					s.expect(text("123456789012")).toExist()
					keepDataReads(s)
				}),
			),
		).resolves.toBeUndefined()

		// a PlanetScale source links to its connection and is removed here, with no token to replace
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([CLOUDFLARE, PLANETSCALE]) })
					s.expect(text("PlanetScale", true)).toExist()
					s.expect(text("acme", true)).toExist()
					s.expect(text("provider requests")).toBeAbsent()
					s.expect(link("Manage PlanetScale connection")).toHaveAttribute(
						"href",
						"/integrations?integration=planetscale",
					)
					s.expect(button(/Replace PlanetScale/)).toBeAbsent()
					s.expect(button("Replace Cloudflare token")).toExist()
					// Beside the figures, the row says its days are shares of a monthly invoice.
					s.expect(
						text("each day shows an even share of the month's invoice for each branch"),
					).toExist()
					s.click(button("Add source")).expectNone()
					s.expect(button(/^PlanetScale/)).toHaveAttribute("disabled")
					s.expect(text("Remove it in the Sources panel")).toExist()
					removed(s, "PlanetScale", PLANETSCALE_SOURCE)
					s.expect(text("acme", true)).toBeAbsent()
					s.expect(text("1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d")).toExist()
					keepDataReads(s)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with several sources of one provider, a row's actions name the account they act on", async () => {
		const github = (sourceId: string, connectionRef: string, accountId: string) =>
			source({ id: sourceId, provider: "github", connectionRef, accountId, requestsThisMonth: 0 })
		const orgs = [
			github(
				"0190f2b3-0000-7000-8000-00000000c061",
				"0190f2b3-0000-4000-8000-00000000e061",
				"example-org",
			),
			github(
				"0190f2b3-0000-7000-8000-00000000c062",
				"0190f2b3-0000-4000-8000-00000000e062",
				"example-labs",
			),
		]
		const secondAws = source({ id: "0190f2b3-0000-7000-8000-00000000c058", accountId: "210987654321" })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([source(), secondAws, OPENROUTER, ...orgs]) })
					// Two organizations: each Remove says which, and neither is the bare name.
					s.expect(button("Remove GitHub source example-org")).toExist()
					s.expect(button("Remove GitHub source example-labs")).toExist()
					s.expect(button("Remove GitHub source")).toBeAbsent()
					// Two AWS accounts: each link says whose connection it opens.
					s.expect(link("Manage AWS connection 123456789012")).toExist()
					s.expect(link("Manage AWS connection 210987654321")).toExist()
					s.expect(link("Manage AWS connection")).toBeAbsent()
					// The org's only OpenRouter source keeps the short names.
					s.expect(button("Replace OpenRouter key")).toExist()
					s.expect(button("Remove OpenRouter source")).toExist()
					// One organization and one account left: no account is needed to tell them apart.
					const one = yield* given({ sources: sources([source(), ...Arr.take(orgs, 1)]) })
					one.expect(button("Remove GitHub source")).toExist()
					one.expect(link("Manage AWS connection")).toExist()
					// A Vercel team is named by its slug, as its row shows it, not by its team id.
					const teams = yield* given({
						sources: sources([
							VERCEL,
							source({
								id: "0190f2b3-0000-7000-8000-00000000c066",
								provider: "vercel",
								accountId: "team_2",
								accountName: "beta",
							}),
						]),
					})
					teams.expect(button("Remove Vercel source acme")).toExist()
					teams.expect(button("Remove Vercel source beta")).toExist()
					teams.expect(link("Manage Vercel connection acme")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the rail offers resources where cost has one, and a service under a region breaks down by them
		await expect(
			run(
				Effect.gen(function* () {
					const underRegion = {
						search: { region: ["north-1"] },
						sources: sources([source(), VERCEL]),
					}
					// A Vercel team's projects are its resources: the rail lists them, the plan fee has none.
					const s = yield* given({ ...underRegion, facets: facetsWith(["web", ""]) })
					s.expect(checkbox("web")).toExist()
					s.expect(checkbox("No resource")).toExist()
					s.expect(link("Unassigned")).toHaveAttribute(
						"href",
						"/cost?groupBy=resource&cloud_service=%5B%22%22%5D&region=%5B%22north-1%22%5D",
					)
					// An org whose cost names no resource gets no such section, and the drill-down passes it over.
					const none = yield* given({ ...underRegion, facets: facetsWith([""]) })
					none.expect(checkbox("No resource")).toBeAbsent()
					none.expect(link("Unassigned")).toHaveAttribute(
						"href",
						"/cost?groupBy=account&cloud_service=%5B%22%22%5D&region=%5B%22north-1%22%5D",
					)
					// A filter by resource from the URL keeps its section, so its checkbox can clear it.
					const filtered = yield* given({
						search: { resource: ["gone"] },
						facets: facetsWith([""]),
					})
					filtered.expect(checkbox("No resource")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a PlanetScale branch is a resource named with its database, in the rail and in the table", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						search: { groupBy: "resource" },
						sources: sources([source(), PLANETSCALE]),
						facets: facetsWith(["orders-prod/main", "search/main", ""]),
						breakdown: {
							...breakdown,
							rows: [
								{ key: "", cost: 900, previousCost: 600 },
								{ key: "orders-prod/main", cost: 300, previousCost: 280 },
								{ key: "search/main", cost: 40, previousCost: 40 },
							],
						},
					})
					// Two databases each have a `main`: the database in the name keeps them apart.
					s.expect(checkbox("orders-prod/main")).toExist()
					s.expect(checkbox("search/main")).toExist()
					// A branch's row breaks down like any resource's: by service, narrowed to it.
					s.expect(link("orders-prod/main")).toHaveAttribute(
						"href",
						"/cost?groupBy=cloud_service&resource=%5B%22orders-prod%2Fmain%22%5D",
					)
					// The AWS cost beside it names no resource.
					s.expect(checkbox("No resource")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// grouped by provider, a row reads the provider's name and filters by its id
		expect.soft(keyLabel("provider", "openrouter")).toBe("OpenRouter")
		expect.soft(keyLabel("provider", "aws")).toBe("AWS")
		expect.soft(keyLabel("provider", "cloudflare")).toBe("Cloudflare")
		expect.soft(keyLabel("provider", "vercel")).toBe("Vercel")
		expect.soft(keyLabel("provider", "planetscale")).toBe("PlanetScale")
		// A Vercel project or a GitHub repository is the row's resource; a charge of neither says so.
		expect.soft(keyLabel("resource", "web")).toBe("web")
		expect.soft(keyLabel("resource", "")).toBe("No resource")
		expect.soft(requestFilters({ resource: ["web"] })).toEqual({ resource: ["web"] })
		expect.soft(keyLabel("provider", "github")).toBe("GitHub")
		// A provider this build does not know still shows, as the rows name it.
		expect.soft(keyLabel("provider", "somecloud")).toBe("somecloud")
		expect.soft(requestFilters({ provider: ["openrouter"] })).toEqual({ provider: ["openrouter"] })
		// The chart's legend names the series the same way.
		expect
			.soft(
				seriesLabels("provider", [
					{ key: "aws", other: false },
					{ key: "openrouter", other: false },
				]),
			)
			.toEqual(["AWS", "OpenRouter"])

		// a view filtered to a provider compares with the period before when that provider's history reaches it
		const decode = (list: ReadonlyArray<SourceWire>) =>
			Schema.decodeSync(CostSourcesResponse)({ sources: list }).sources
		const aws = decode([source()])
		const both = decode([
			source(),
			source({ id: OPENROUTER_SOURCE, provider: "openrouter", backfillDate: "2026-10-13" }),
		])
		// OpenRouter keeps four weeks: the 30 days before the window are beyond its history.
		expect.soft(previousPeriodOf(both, WINDOW, 30, {})).toBe("beyond")
		expect.soft(previousPeriodOf(both, WINDOW, 30, { provider: ["openrouter"] })).toBe("beyond")
		expect.soft(previousPeriodOf(both, WINDOW, 30, { provider: ["aws"] })).toBe("synced")
		expect.soft(previousPeriodOf(aws, WINDOW, 30, {})).toBe("synced")
	})

	it("the table says when it stops at its limit, and by which order", async () => {
		const withRows = (count: number, sort?: "change") =>
			given({
				search: sort === undefined ? {} : { sort },
				breakdown: {
					...breakdown,
					rows: Arr.makeBy(count, (index) => ({ key: `svc-${index}`, cost: 10, previousCost: 5 })),
				},
			})
		await expect(
			run(
				Effect.gen(function* () {
					;(yield* withRows(99)).expect(text("are listed. Filter the page")).toBeAbsent()
					;(yield* withRows(100))
						.expect(text("Only the 100 that cost the most are listed."))
						.toExist()
					;(yield* withRows(100, "change"))
						.expect(text("Only the 100 that changed the most are listed."))
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("no change is shown against a period a source is still backfilling, or older than the history read", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					// The window starts Oct 12 and covers 30 days: the period before starts Sep 12.
					const backfilling = (backfillDate: string) =>
						given({
							search: { groupBy: "region" },
							sources: sources([
								source({ status: "syncing", historyComplete: false, backfillDate }),
							]),
						})
					const syncing = yield* backfilling("2026-10-01")
					syncing.expect(text("The 30 days before are still syncing")).toExist()
					syncing.expect(text("+$200.00")).toBeAbsent()
					syncing.expect(text("+$300.00")).toBeAbsent()
					// History that reaches the start of the period before is enough, complete or not.
					const reached = yield* backfilling("2026-09-01")
					reached.expect(text("+$200.00")).toExist()
					reached.expect(text("The 30 days before are still syncing")).toBeAbsent()
					// A year's window: the year before starts ahead of the history read.
					const year = yield* given({
						search: { groupBy: "region" },
						sources: sources([source({ historyComplete: true, backfillDate: "2025-11-01" })]),
						totals: totals({ days: 365 }),
					})
					year.expect(text("The 365 days before start earlier than the history read")).toExist()
					year.expect(text("+$200.00")).toBeAbsent()
					// A paused source with cost and short history holds the comparison back; one that never synced does not.
					const withPaused = (paused: Partial<SourceWire>) =>
						given({
							search: { groupBy: "region" },
							sources: sources([
								source(),
								source({
									id: "0190f2b3-0000-7000-8000-00000000c058",
									status: "paused",
									...paused,
								}),
							]),
						})
					const short = yield* withPaused({ backfillDate: "2026-10-01", historyComplete: false })
					short.expect(text("The 30 days before start earlier than the history read")).toExist()
					short.expect(text("+$200.00")).toBeAbsent()
					const never = yield* withPaused({
						backfillDate: null,
						watermarkDate: null,
						historyComplete: false,
					})
					never.expect(text("+$200.00")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a source whose sync fails shows the provider's error; a paused one says its history stays
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						sources: sources([
							source({ status: "error", lastError: "AccessDeniedException: not authorized" }),
							source({
								id: "0190f2b3-0000-7000-8000-00000000c058",
								accountId: "210987654321",
								status: "paused",
							}),
						]),
					})
					s.expect(text("Sync failing")).toExist()
					s.expect(text("AccessDeniedException: not authorized")).toExist()
					s.expect(text("This connection no longer supplies cost. Its history stays.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the wait says what each unsynced provider brings in, a failing AWS source included", async () => {
		const unsynced = {
			watermarkDate: null,
			backfillDate: null,
			historyComplete: false,
			lastSyncedAt: null,
		} as const
		const pending = (over: Partial<SourceWire>) => source({ ...unsynced, status: "pending", ...over })
		const openRouter = pending({ id: OPENROUTER_SOURCE, provider: "openrouter" })
		const failingAws = source({
			...unsynced,
			status: "error",
			lastError: "AccessDeniedException",
			lastErrorReason: "not_ready",
		})
		const github = pending({
			id: "0190f2b3-0000-7000-8000-00000000c061",
			provider: "github",
			accountId: "example-org",
		})
		const vercel = pending({
			id: VERCEL_SOURCE,
			provider: "vercel",
			accountId: "team_1",
			accountName: "acme",
		})
		await expect(
			run(
				Effect.gen(function* () {
					const alone = yield* given({ sources: sources([openRouter]) })
					alone
						.expect(text("It brings in the last four weeks, which is all OpenRouter keeps"))
						.toExist()
					// The AWS source failed its first pull and will bring in months when it retries.
					const two = yield* given({ sources: sources([failingAws, openRouter]) })
					two.expect(text("Waiting for the first sync")).toExist()
					two.expect(text("AWS brings in this month and the last")).toExist()
					two.expect(text("OpenRouter brings in its last four weeks")).toExist()
					const gh = yield* given({ sources: sources([github]) })
					gh.expect(
						text("It brings in this month and the last, then the two months before"),
					).toExist()
					// Each provider on the page is named.
					const all = yield* given({ sources: sources([failingAws, openRouter, github, vercel]) })
					all.expect(text("AWS brings in this month and the last")).toExist()
					all.expect(text("OpenRouter brings in its last four weeks")).toExist()
					all.expect(text("GitHub brings in this month and the last")).toExist()
					all.expect(text("Vercel brings in this month and the last")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the provider search narrows the cards by name and what they bring in, groups what is left and offers a request
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ sources: sources([]) })
					s.click(button("Add a cost source")).expectNone()
					s.expect(text("Cloud and platforms")).toExist()
					s.expect(text("AI", true)).toExist()
					s.expect(button(/^Google Cloud/)).toExist()
					s.expect(button("Don't see your provider? Request it")).toExist()
					s.type(HtmlLocator.role("textbox", { name: "Search providers" }), "invoice")
					s.expect(button(/^PlanetScale/)).toExist()
					s.expect(button(/^OpenRouter/)).toBeAbsent()
					s.expect(text("AI", true)).toBeAbsent()
					s.type(HtmlLocator.role("textbox", { name: "Search providers" }), " Hetzner ")
					s.expect(text("No providers match")).toExist()
					s.click(button("Request Hetzner")).expectNone()
					s.expect(inside(dialog, text("Add a cost source"))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
