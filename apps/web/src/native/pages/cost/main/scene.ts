// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cost page in an HtmlScene on fixture reads, for its scene and grants tests. */
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import {
	CostBreakdownResponse,
	CostServiceLinkListResponse,
	CostSourcesResponse,
	CostTimeseriesResponse,
	CostTotalsResponse,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { urlToAppRoute } from "../../../../route"
import { fromString } from "foldkit/url"
import { Navigate } from "../../../app-requests"
import { readKey } from "../../../queries/cost-page"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { type CostFacets, groupByOf, type Search } from "../shared/derive"
import { CostPageNoDeps } from "./CostPage"
import type { CostModel } from "./def"
import { costSeed } from "./fixtures"

export const ORG = "org_acme"
export const WINDOW = { startTime: "2026-10-12 00:00:00", endTime: "2026-11-10 14:30:00" }
export const NOW = Date.UTC(2026, 10, 10, 14, 30)

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string, exact = false) => Locator.text(value, { exact })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const table = (name: string | RegExp) => HtmlLocator.role("table", { name })
export const alertDialog = HtmlLocator.role("alertdialog")
export const dialog = HtmlLocator.role("dialog")
export const inside = Locator.inside

export type SourceWire = (typeof CostSourcesResponse.Encoded)["sources"][number]

export const source = (over: Partial<SourceWire> = {}): SourceWire => ({
	id: "0190f2b3-0000-7000-8000-00000000c057",
	provider: "aws",
	connectionRef: "0190f2b3-0000-7000-8000-00000000a057",
	accountId: "123456789012",
	status: "ok",
	watermarkDate: "2026-11-09",
	backfillDate: "2025-10-01",
	historyComplete: true,
	lastSyncedAt: NOW - 3_600_000,
	lastError: null,
	lastErrorReason: null,
	requestsThisMonth: 86,
	...over,
})

export const sources = (list: ReadonlyArray<SourceWire>) =>
	Schema.decodeSync(CostSourcesResponse)({ sources: list })

export const totals = (over: Partial<typeof CostTotalsResponse.Encoded> = {}) =>
	Schema.decodeSync(CostTotalsResponse)({
		cost: 1200,
		previousCost: 1000,
		estimatedDays: 2,
		currency: "USD",
		currencies: ["USD"],
		days: 30,
		...over,
	})

export const timeseries = Schema.decodeSync(CostTimeseriesResponse)({
	days: ["2026-11-08", "2026-11-09"],
	series: [
		{ key: "north-1", other: false, total: 900, points: [440, 460] },
		{ key: "", other: false, total: 300, points: [150, 150] },
	],
	estimatedFrom: "2026-11-09",
	currency: "USD",
})

export const breakdown = Schema.decodeSync(CostBreakdownResponse)({
	currency: "USD",
	rows: [
		{ key: "north-1", cost: 900, previousCost: 600 },
		{ key: "", cost: 300, previousCost: 400 },
	],
})

export const noFacets: CostFacets = {
	provider: [],
	account: [],
	service: [],
	cloud_service: [],
	resource: [],
	service_category: [],
	region: [],
}

const NO_LINKS = Schema.decodeSync(CostServiceLinkListResponse)({ links: [] })

type Read<A> = A | LoadFailure | null

export type Given = Readonly<{
	search?: Search
	/** `null` keeps the read pending. */
	sources?: Read<CostSourcesResponse>
	totals?: Read<CostTotalsResponse>
	timeseries?: Read<CostTimeseriesResponse>
	breakdown?: Read<CostBreakdownResponse>
	facets?: Read<CostFacets>
	links?: Read<CostServiceLinkListResponse>
	/** `null` keeps the session pending; `self-hosted` has no session and every permission. */
	grants?: ReadonlyArray<Policy.Permission> | null | "self-hosted"
	model?: Partial<CostModel>
}>

const isFailure = (value: unknown): value is LoadFailure =>
	typeof value === "object" && value !== null && "recovery" in value

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])

export const costProps = (search: Search, isSelfHosted = false) => ({
	search,
	context: fixtureNativeContext({ orgId: ORG, timeZone: "UTC", requiresSession: !isSelfHosted }),
	media: DESKTOP_MEDIA,
})

/** The page on a session holding every permission by default, its reads answered as `options` says. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const isSelfHosted = options.grants === "self-hosted"
		const s = yield* HtmlScene.make(CostPageNoDeps, costProps(options.search ?? {}, isSelfHosted))
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.given(costSeed(options.model))
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.keepPending("chartRuntime")
		s.keepPending("themeColors")
		const grants = options.grants === undefined ? Policy.allPermissions : options.grants
		if (grants === null) s.keepPending("grants")
		else if (grants !== "self-hosted") s.loaded("grants", grants)
		const links = options.links === undefined ? NO_LINKS : options.links
		if (links === null) s.keepPending("links")
		else if (isFailure(links)) s.loadFailed("links", links)
		else s.loaded("links", links)
		const answeredSources = options.sources === undefined ? sources([source()]) : options.sources
		if (answeredSources === null) s.keepPending("sources")
		else if (isFailure(answeredSources)) s.loadFailed("sources", answeredSources)
		else s.loaded("sources", answeredSources)
		const generation = options.model?.readGeneration ?? 0
		const groupBy = groupByOf(options.search ?? {})
		answer(isOn(s, "totals"), options.totals === undefined ? totals() : options.totals, {
			keep: () => s.keepPending("totals"),
			fail: (failure) => s.loadFailed("totals", failure),
			load: (value) => s.loaded("totals", { key: readKey({ generation }), value }),
		})
		answer(isOn(s, "timeseries"), options.timeseries === undefined ? timeseries : options.timeseries, {
			keep: () => s.keepPending("timeseries"),
			fail: (failure) => s.loadFailed("timeseries", failure),
			load: (value) => s.loaded("timeseries", { key: readKey({ generation, groupBy }), value }),
		})
		answer(isOn(s, "breakdown"), options.breakdown === undefined ? breakdown : options.breakdown, {
			keep: () => s.keepPending("breakdown"),
			fail: (failure) => s.loadFailed("breakdown", failure),
			load: (value) => s.loaded("breakdown", { key: readKey({ generation, groupBy }), value }),
		})
		answer(isOn(s, "facets"), options.facets === undefined ? noFacets : options.facets, {
			keep: () => s.keepPending("facets"),
			fail: (failure) => s.loadFailed("facets", failure),
			load: (value) => s.loaded("facets", { key: readKey({ generation }), value }),
		})
		return s
	})

export type Scene = Effect.Success<ReturnType<typeof given>>

/** Whether a read is on: it has args. */
export const isOn = (s: Scene, name: string): boolean =>
	Arr.some(s.queryInfo, (query) => query.name === name && query.args !== undefined)

/** Answers a window read that is on; one that is off stays so. */
const answer = <A>(
	isReadOn: boolean,
	value: Read<A>,
	steps: Readonly<{ keep: () => void; fail: (failure: LoadFailure) => void; load: (value: A) => void }>,
) => {
	if (!isReadOn) return
	if (value === null) steps.keep()
	else if (isFailure(value)) steps.fail(value)
	else steps.load(value)
}

/** The search the page navigated to, read off the URL by the app's router; the Navigate is resolved. */
export const navigated = (s: Scene): Search => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	s.resolve(Navigate, Component.noop)
	const route = urlToAppRoute(Option.getOrThrow(fromString(`https://app.maple.test${url}`)))
	return route._tag === "Cost" ? route.search : {}
}

/** Leaves the window's reads a removal started over unanswered. */
export const keepDataReads = (s: Scene) => {
	if (isOn(s, "totals")) s.keepPending("totals")
	if (isOn(s, "timeseries")) s.keepPending("timeseries")
	if (isOn(s, "breakdown")) s.keepPending("breakdown")
	if (isOn(s, "facets")) s.keepPending("facets")
}
