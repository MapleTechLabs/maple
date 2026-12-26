// A page's `preload` warms the cache entries its first frame watches: each preloaded read must carry
// the args the mounted page asks for, or the page misses the cache and fetches again.
import { Story } from "effect/ui/testing"
import { ChartRuntimeMessage, LoadChartRuntime } from "@maple/views/kit/charts/ChartEnv"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Order, Predicate, Record as Rec, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { AUTO, homeKey } from "../data/overview-layout"
import { DEFAULT_HINT } from "../pages/overview/data"
import { OVERVIEW_NOW } from "../pages/overview/fixture-data"
import { overviewFixtureProps } from "../pages/overview/fixtures"
import { OperatorOverviewNoDeps } from "../pages/overview/OperatorOverview"
import { overviewPreload, overviewReadsAt, telemetryReads } from "../pages/overview/preload"
import { errorsHubPreload, errorsHubReadsAt } from "../pages/errors"
import { hubFixtureProps } from "../pages/errors/hub-fixtures"
import { ErrorsHubPageNoDeps } from "../pages/errors/HubPage"
import { logsListFixtureProps } from "../pages/logs/fixtures"
import { logsListPreload, logsListReadsAt } from "../pages/logs/list"
import { LogsListPageNoDeps } from "../pages/logs/LogsListPage"
import { serviceDetailPreload, serviceDetailReadsAt } from "../pages/service-detail"
import { serviceDetailFixtureProps } from "../pages/service-detail/fixtures"
import { ServiceDetailPageNoDeps } from "../pages/service-detail/ServiceDetailPage"
import { DashboardId } from "@maple/domain/http"
import { AppRoute } from "../route"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../context"
import { hubPageSpec } from "../pages/alerts/hub"
import { HubPageNoDeps } from "../pages/alerts/hub/HubPage"
import { dashboardsListSpec } from "../pages/dashboards/list"
import { ListPageNoDeps } from "../pages/dashboards/list/ListPage"
import { dashboardViewSpec } from "../pages/dashboards/view"
import { ViewPageNoDeps } from "../pages/dashboards/view/ViewPage"
import { infraOverviewPreload, infraSourceReadsAt } from "../pages/infra/overview"
import { overviewFixtureProps as infraFixtureProps } from "../pages/infra/overview/fixtures"
import { OverviewPageNoDeps as InfraOverviewNoDeps } from "../pages/infra/overview/OverviewPage"
import { investigationsListPageSpec } from "../pages/investigations/list"
import { InvestigationsListNoDeps } from "../pages/investigations/list/ListPage"
import { AsyncResult } from "effect/reactivity"
import type { NativePreload } from "./define"

type Watch = Readonly<{ query: string; args: unknown }>

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown))

/** The cache's key for args: sorted keys, `undefined` fields dropped, as the query cache keys them. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, inner: unknown) =>
		isRecord(inner) && !Arr.isArray(inner)
			? Rec.fromEntries(
					Arr.sort(
						Rec.toEntries(inner),
						Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key),
					),
				)
			: inner,
	)

/** A preloaded query's name: its `Context` key, which the cache and `queryInfo` both use. */
const nameOf = (preload: NativePreload<unknown>): string =>
	Predicate.hasProperty(preload.query, "key") ? String(preload.query.key) : ""

/** Each preloaded read and whether the page watches the same cache entry. */
const coverage = (preloads: ReadonlyArray<NativePreload<unknown>>, watches: ReadonlyArray<Watch>) =>
	Arr.map(preloads, (preload) => {
		const name = nameOf(preload)
		const key = canonical(preload.args)
		// A `queryMany` entry watches a list of args, one entry each.
		const isWatched = Arr.some(
			watches,
			(watch) =>
				watch.query === name &&
				Arr.some(Arr.isArray(watch.args) ? watch.args : [watch.args], (args) =>
					Predicate.isNotUndefined(args) ? canonical(args) === key : false,
				),
		)
		return { query: name, isWatched }
	})

const allWatched = (preloads: ReadonlyArray<NativePreload<unknown>>, watches: ReadonlyArray<Watch>) =>
	expect(Arr.filter(coverage(preloads, watches), (read) => !read.isWatched)).toEqual([])

const WINDOW = { startTime: "2026-12-01 10:00:00", endTime: "2026-12-01 22:00:00" }

describe("page preloads warm the entries the page watches", () => {
	it.each([
		{ hint: { ...DEFAULT_HINT, seen: true, hasSampling: true }, search: {} },
		{ hint: DEFAULT_HINT, search: { environment: "staging" } },
		{ hint: DEFAULT_HINT, search: {} },
	])("overview %j: the entry, then every read before the facets answer", ({ hint, search }) => {
		const props = overviewFixtureProps("org_preload", search, {})
		const s = Story.start(OperatorOverviewNoDeps, props).resolve(
			LoadChartRuntime,
			ChartRuntimeMessage.CompletedLoadChartRuntime(),
		)
		allWatched([overviewPreload(props.context, props.search)], s.queryInfo)
		const entry = { nowMs: OVERVIEW_NOW, hint }
		s.loaded("entry", entry)
		const reads = overviewReadsAt(props.context, props.search, entry)
		allWatched(reads, s.queryInfo)
		// A sampled org's refinement starts beside the series; an unseen org warms the likely reads.
		expect(Arr.map(coverage(reads, s.queryInfo), (read) => read.query).length).toBe(hint.seen ? 7 : 6)
	})

	it("overview: a remembered order's reads start before the facets and the probes", () => {
		const home = { layout: AUTO, visits: [], shown: ["services", "telemetry"] } as const
		const props = overviewFixtureProps("org_preload", {}, { home })
		const s = Story.start(OperatorOverviewNoDeps, props).resolve(
			LoadChartRuntime,
			ChartRuntimeMessage.CompletedLoadChartRuntime(),
		)
		const entry = { nowMs: OVERVIEW_NOW, hint: { ...DEFAULT_HINT, seen: true } }
		s.loaded("entry", entry)
		allWatched(overviewReadsAt(props.context, props.search, entry), s.queryInfo)
		s.loaded("home", { key: homeKey("org_preload", "user_fixture"), state: home })
		const reads = telemetryReads(props.context, props.search, entry, home.shown)
		expect(reads.length).toBeGreaterThanOrEqual(4)
		allWatched(reads, s.queryInfo)
	})

	it.each([{}, { timePreset: "1h", severities: ["ERROR"] }])(
		"logs %j: the window, then the list, volume and facets",
		(search) => {
			const props = logsListFixtureProps(search, "checkout")
			const s = Story.start(LogsListPageNoDeps, props)
			allWatched(logsListPreload(props), s.queryInfo)
			const window = { window: WINDOW, nowMs: 1 }
			s.loaded("window", window)
			const reads = logsListReadsAt(props, window)
			expect(reads).toHaveLength(3)
			allWatched(reads, s.queryInfo)
		},
	)

	it("preloads page one, counts and the window summary for error searches", () => {
		for (const search of [
			{},
			{ sort: "last_seen" as const, service: "api" },
			{ view: "all" as const, q: "timeout" },
		] as const) {
			const props = hubFixtureProps("org_preload", search, { requiresSession: true })
			const s = Story.start(ErrorsHubPageNoDeps, props).resolve(ReadRememberedFilterSections, {})
			allWatched(errorsHubPreload(props), s.queryInfo)
			const window = { window: WINDOW, nowMs: 1 }
			s.loaded("window", window)
			const reads = errorsHubReadsAt(props, window)
			expect.soft(reads.length, JSON.stringify(search)).toBe(props.search.sort === "last_seen" ? 1 : 2)
			allWatched(reads, s.queryInfo)
		}
	})

	it("preloads the service window, header and active tab", () => {
		for (const { search, count } of [
			{ search: {}, count: 7 },
			{ search: { tab: "operations" }, count: 2 },
			{ search: { tab: "api", environments: ["production"] }, count: 0 },
		] as const) {
			const props = serviceDetailFixtureProps("org_preload", { serviceName: "checkout", search })
			const s = Story.start(ServiceDetailPageNoDeps, props)
			allWatched(serviceDetailPreload(props), s.queryInfo)
			const window = { window: WINDOW, nowMs: 1 }
			s.loaded("window", window)
			const reads = serviceDetailReadsAt(props, window)
			expect(reads.length).toBe(count)
			allWatched(reads, s.queryInfo)
		}
	})

	const envelope = {
		context: fixtureNativeContext({ orgId: "org_preload", timeZone: "UTC", requiresSession: true }),
		media: DESKTOP_MEDIA,
	}

	it("preloads the HTTP reads for each alert tab", () => {
		for (const section of [
			"inbox",
			"routing",
			"uptime",
			"slos",
			"on-call",
			"maintenance",
			"silences",
		] as const) {
			const route =
				section === "inbox"
					? AppRoute.Alerts({ search: {} })
					: AppRoute.AlertsSection({ section, search: {} })
			const s = Story.start(HubPageNoDeps, hubPageSpec.props(route, envelope))
			const preloads = hubPageSpec.preload?.(route, envelope, 0) ?? []
			expect.soft(preloads.length, String(section)).toBeGreaterThan(2)
			allWatched(preloads, s.queryInfo)
		}
	})

	it("dashboards list and view: the grants, the view's shares and chart library", () => {
		{
			const list = AppRoute.Dashboards({ search: {} })
			const listStory = Story.start(ListPageNoDeps, dashboardsListSpec.props(list, envelope))
			allWatched(dashboardsListSpec.preload?.(list, envelope, 0) ?? [], listStory.queryInfo)
			const view = AppRoute.Dashboard({ dashboardId: DashboardId.make("dash_1"), search: {} })
			const viewStory = Story.start(ViewPageNoDeps, dashboardViewSpec.props(view, envelope))
			const preloads = dashboardViewSpec.preload?.(view, envelope, 0) ?? []
			expect.soft(preloads).toHaveLength(3)
			allWatched(preloads, viewStory.queryInfo)
		}
		{
			// infra overview: the window, its presence probe, then each source the org has
			const props = infraFixtureProps("org_preload", {})
			const s = Story.start(InfraOverviewNoDeps, props)
			allWatched(infraOverviewPreload(props), s.queryInfo)
			const window = { window: WINDOW, nowMs: 1, locale: "en-US" }
			s.loaded("window", window)
			const present = ["hosts", "k8sPods"] as const
			s.loaded("presence", present)
			const reads = infraSourceReadsAt(props, window, AsyncResult.success(present))
			// Every source read the page starts is warmed, and no other.
			const watchedSources = Arr.filter(
				s.queryInfo,
				(info) => info.query === "maple/ReadInfraSource" && info.args !== undefined,
			)
			expect.soft(reads.length).toBe(watchedSources.length)
			expect.soft(reads.length).toBeGreaterThan(0)
			allWatched(reads, s.queryInfo)
		}
		{
			// investigations list: page one, the budget, presence and grants
			const route = AppRoute.Investigations({ search: {} })
			const s = Story.start(InvestigationsListNoDeps, investigationsListPageSpec.props(route, envelope))
			const preloads = investigationsListPageSpec.preload?.(route, envelope, 0) ?? []
			expect.soft(preloads).toHaveLength(4)
			allWatched(preloads, s.queryInfo)
		}
	})
})
