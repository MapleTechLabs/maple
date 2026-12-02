// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/cloudflare/$zoneName` asks for and derives, ported from the Foldkit scene tests, and
// the facets, which only draw inside the filter popover (no baseline holds them).
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { effectUiHtml } from "@maple/views/parity/render"
import { initFilterSections, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Status, type ZoneDetail } from "../../../../page/infra-integrations/cloudflare/data"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import { Navigate } from "../../../app-requests"
import { RefreshCloudflareIngest } from "../../../queries/cloudflare-infra"
import { ZoneMessage as Msg } from "./def"
import { sectionOf, type ZoneSearch } from "./derive"
import { FACETS, NOW, SECURITY } from "./fixture-data"
import { FilterSidebar } from "./Filters"
import { zoneFixtureProps } from "./fixtures"
import { ZonePageNoDeps } from "./ZonePage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }

const DETAIL: ZoneDetail = {
	statusBuckets: [{ bucket: "2026-10-01T00:00:00Z", statusClass: "2xx", requests: 900 }],
	cacheBuckets: [],
	latencyBuckets: [],
	ignoredFilters: [],
	latencyIgnoredFilters: [],
}

const entered = (search: ZoneSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ZonePageNoDeps, {
			...zoneFixtureProps("org_acme", { search }),
			zoneName: "acme.test",
		})
		s.resolve(ReadRememberedFilterSections, {})
		s.keepPending("chartRuntime").keepPending("themeColors").keepPending("status").keepPending("usage")
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		s.keepPending("dns").keepPending("security").keepPending("facets").keepPending("zones")
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Pick<Steps, "queryInfo">, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** The pending navigation, resolved: its URL and whether it replaces. */
const navigatedTo = (s: Steps) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args && "isReplace" in args
		? { url: String(args.url), isReplace: args.isReplace === true }
		: undefined
}

const withDetail = (s: Steps) => {
	s.loaded("detail", DETAIL)
	return s
}

describe("cloudflare zone", () => {
	it("the window asks for the facets, signals, DNS, security and the zone rollup", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					const service = { ...WINDOW, serviceName: "cloudflare/acme.test" }
					assert.deepInclude(argsOf(s, "detail"), service)
					assert.deepInclude(argsOf(s, "dns"), service)
					assert.deepInclude(argsOf(s, "security"), service)
					assert.deepInclude(argsOf(s, "facets"), service)
					assert.deepInclude(argsOf(s, "zones"), WINDOW)
					assert.isUndefined(argsOf(s, "breakdown"))
					s.keepPending("detail")
				}),
			),
		).resolves.toBeUndefined())

	it("the breakdown mounts once the detail has rows, and re-asks per dimension", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = withDetail(yield* entered())
					assert.deepInclude(argsOf(s, "breakdown"), { dimension: "path", limit: 100 })
					s.keepPending("breakdown")
					s.send(Msg.ChangedBreakdownSearch({ value: "prod" }))
					s.send(Msg.ClickedDimension({ dimension: "host" }))
					assert.strictEqual(s.model.breakdownSearch, "")
					assert.deepInclude(argsOf(s, "breakdown"), { dimension: "host" })
					s.keepPending("breakdown")
				}),
			),
		).resolves.toBeUndefined())

	it("the live lookup runs only on request, and typing returns to the stored rows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = withDetail(yield* entered())
					s.keepPending("breakdown")
					s.send(Msg.ChangedBreakdownSearch({ value: " widget " }))
					assert.isUndefined(argsOf(s, "liveTraffic"))
					s.send(Msg.ClickedSearchLive())
					assert.strictEqual(s.model.liveQuery, "widget")
					assert.deepInclude(argsOf(s, "liveTraffic"), { contains: "widget", dimension: "path" })
					s.keepPending("liveTraffic")
					s.send(Msg.ChangedBreakdownSearch({ value: "x" }))
					assert.isNull(s.model.liveQuery)
				}),
			),
		).resolves.toBeUndefined())

	it("a row toggles its value into the page filter; clearing keeps the window and tab", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ timePreset: "1d", tab: "dns" })
					s.keepPending("detail")
					s.send(Msg.ToggledFilter({ key: "paths", value: "/checkout" })).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(s), {
						url: "/infra/cloudflare/acme.test?paths=%5B%22%2Fcheckout%22%5D&timePreset=1d&tab=dns",
						isReplace: false,
					})
					const filtered = yield* entered({
						timePreset: "1d",
						paths: ["/checkout"],
						hosts: ["acme.test"],
					})
					filtered.keepPending("detail")
					filtered.send(Msg.ClickedClearFilters()).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(filtered), {
						url: "/infra/cloudflare/acme.test?timePreset=1d",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("the tab is written in place, and a tab without its dataset shows traffic", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.keepPending("detail")
					s.send(Msg.ClickedTab({ tab: "security" })).expectExact(Navigate)
					assert.deepStrictEqual(navigatedTo(s), {
						url: "/infra/cloudflare/acme.test?tab=security",
						isReplace: true,
					})
					assert.strictEqual(sectionOf({ tab: "security" }, null, null), "traffic")
					assert.strictEqual(sectionOf({ tab: "security" }, null, SECURITY), "security")
				}),
			),
		).resolves.toBeUndefined())

	it("the ingest poll advances the clock, so a silent connection turns stalled", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.keepPending("detail")
					s.send(Msg.TickedIngestPoll({ nowMs: 31 * 60_000 }))
						.expectHas(RefreshCloudflareIngest)
						.resolve(RefreshCloudflareIngest, Component.noop)
					assert.strictEqual(s.model.tickedMs, 31 * 60_000)
					const status = Schema.decodeSync(Status)({
						connected: true,
						accountId: "acc_a",
						accountName: "Acme",
						connectedByUserId: null,
						scope: null,
						analyticsCapable: true,
						connectedAt: 0,
						accounts: [],
						zones: [],
						workers: null,
					})
					expect(ingestPhaseOf(status, null, 0)?.kind).toBe("discovering")
					expect(ingestPhaseOf(status, null, 31 * 60_000)?.kind).toBe("stalled")
				}),
			),
		).resolves.toBeUndefined())
})

describe("cloudflare zone facets", () => {
	const sidebar = (filters: Readonly<Record<string, ReadonlyArray<string>>>, onClear?: string) =>
		effectUiHtml((h) =>
			FilterSidebar(h, {
				filters,
				facets: { value: FACETS, isWaiting: false, failure: null },
				mainFailure: null,
				isOpen: true,
				sections: initFilterSections(),
				isChipsExpanded: false,
				toSectionsMessage: () => undefined,
				onOpen: () => undefined,
				onToggle: () => undefined,
				onRemove: () => undefined,
				onClear,
				onExpand: undefined,
			}),
		)

	it("lists every facet section, and offers Clear once filtered", async () => {
		const html = await sidebar({})
		const titles = [
			"Path",
			"Host",
			"Status class",
			"Cache status",
			"Country",
			"Method",
			"Protocol",
			"Device",
		]
		expect(Arr.filter(titles, (title) => !html.includes(title))).toEqual([])
		expect(html).toContain("/docs")
		expect(html).not.toContain("Clear all")
		const filtered = await sidebar({ statusClasses: ["5xx"] }, "clear")
		expect(filtered).toContain("Clear all")
	})
})
