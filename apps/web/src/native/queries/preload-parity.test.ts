// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A page's `preload` warms the cache entries its first frame watches: each preloaded read must carry
// the args the mounted page asks for, or the page misses the cache and fetches again.
import { Query } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { ChartRuntimeMessage, LoadChartRuntime } from "@maple/views/kit/charts/ChartEnv"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Predicate, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { DEFAULT_HINT } from "../pages/overview/data"
import { OVERVIEW_NOW } from "../pages/overview/fixture-data"
import { overviewFixtureProps } from "../pages/overview/fixtures"
import { OperatorOverviewNoDeps } from "../pages/overview/OperatorOverview"
import { overviewPreload, overviewReadsAt } from "../pages/overview/preload"
import { errorsHubPreload, errorsHubReadsAt } from "../pages/errors"
import { hubFixtureProps } from "../pages/errors/hub-fixtures"
import { ErrorsHubPageNoDeps } from "../pages/errors/HubPage"
import { logsListFixtureProps } from "../pages/logs/fixtures"
import { logsListPreload, logsListReadsAt } from "../pages/logs/list"
import { LogsListPageNoDeps } from "../pages/logs/LogsListPage"
import type { NativePreload } from "./define"

type Watch = Readonly<{ query: string; args: unknown }>

/** Each preloaded read and whether the page watches the same cache entry. */
const coverage = (preloads: ReadonlyArray<NativePreload<unknown>>, watches: ReadonlyArray<Watch>) =>
	Arr.map(preloads, (preload) => {
		const def = Query.defOf(preload.query)
		const key = def.argsKey(preload.args)
		// A `queryMany` entry watches a list of args, one entry each.
		const isWatched = Arr.some(
			watches,
			(watch) =>
				watch.query === def.name &&
				Arr.some(Array.isArray(watch.args) ? watch.args : [watch.args], (args) =>
					Predicate.isNotUndefined(args) ? def.argsKey(args) === key : false,
				),
		)
		return { query: def.name, isWatched }
	})

const allWatched = (preloads: ReadonlyArray<NativePreload<unknown>>, watches: ReadonlyArray<Watch>) =>
	expect(Arr.filter(coverage(preloads, watches), (read) => !read.isWatched)).toEqual([])

const story = <A, E>(steps: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** Whether `name` names one of the page's queries (a real membership check on its results). */
const isQueryOf = <Q extends object>(queries: Q, name: string): name is Extract<keyof Q, string> =>
	name in queries

/** The reads and Commands each story left pending already, by name and args. */
const kept = new WeakMap<object, Set<string>>()

/** Only the args matter here: every read the page started is left pending, once. */
const settled = <C extends Story.AnyComponent>(s: Story.Steps<C>): Story.Steps<C> => {
	const seen = kept.get(s) ?? new Set<string>()
	kept.set(s, seen)
	const isNew = (key: string) => !seen.has(key) && seen.add(key) !== undefined
	Arr.forEach(s.queryInfo, (info) => {
		if (
			info.args !== undefined &&
			!(Array.isArray(info.args) && info.args.length === 0) &&
			isQueryOf(s.queries, info.name) &&
			isNew(`${info.name} ${JSON.stringify(info.args)}`)
		)
			s.keepPending(info.name)
	})
	return s
}

describe("page preloads warm the entries the page watches", () => {
	it("overview: the entry, then every read before the facets answer", () =>
		story(
			Effect.gen(function* () {
				const props = overviewFixtureProps("org_preload", {}, {})
				const s = (yield* Story.make(OperatorOverviewNoDeps, props)).resolve(
					LoadChartRuntime,
					ChartRuntimeMessage.CompletedLoadChartRuntime(),
				)
				allWatched([overviewPreload(props.context, props.search)], s.queryInfo)
				const entry = { nowMs: OVERVIEW_NOW, hint: { ...DEFAULT_HINT, seen: true, hasSampling: true } }
				settled(s).loaded("entry", entry)
				const reads = overviewReadsAt(props.context, props.search, entry)
				allWatched(reads, s.queryInfo)
				settled(s)
				expect(Arr.map(coverage(reads, s.queryInfo), (read) => read.query)).toContain(
					"maple/GetOverviewThroughputRefinement",
				)
			}),
		))

	it("overview: an unseen org warms the facets, counts and usage only", () =>
		story(
			Effect.gen(function* () {
				const props = overviewFixtureProps("org_preload", { environment: "staging" }, {})
				const s = (yield* Story.make(OperatorOverviewNoDeps, props)).resolve(
					LoadChartRuntime,
					ChartRuntimeMessage.CompletedLoadChartRuntime(),
				)
				const entry = { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT }
				settled(s).loaded("entry", entry)
				allWatched(overviewReadsAt(props.context, props.search, entry), s.queryInfo)
				settled(s)
			}),
		))

	it.each([{}, { timePreset: "1h", severities: ["ERROR"] }])("logs %j: the window, then the list, volume and facets", (search) =>
		story(
			Effect.gen(function* () {
				const props = logsListFixtureProps(search, "checkout")
				const s = yield* Story.make(LogsListPageNoDeps, props)
				allWatched(logsListPreload(props), s.queryInfo)
				const window = {
					window: { startTime: "2026-12-01 10:00:00", endTime: "2026-12-01 11:00:00" },
					nowMs: 1,
				}
				settled(s).loaded("window", window)
				const reads = logsListReadsAt(props, window)
				expect(reads).toHaveLength(3)
				allWatched(reads, s.queryInfo)
				settled(s)
			}),
		),
	)

	it.each([{}, { sort: "volume" as const, service: "api" }, { view: "all" as const, q: "timeout" }])(
		"errors %j: page one, the counts, then the window's summary",
		(search) =>
			story(
				Effect.gen(function* () {
					const props = hubFixtureProps("org_preload", search, { requiresSession: true })
					const s = (yield* Story.make(ErrorsHubPageNoDeps, props)).resolve(
						ReadRememberedFilterSections,
						{},
					)
					allWatched(errorsHubPreload(props), s.queryInfo)
					const window = {
						window: { startTime: "2026-12-01 10:00:00", endTime: "2026-12-02 10:00:00" },
						nowMs: 1,
					}
					settled(s).loaded("window", window)
					allWatched(errorsHubReadsAt(props, window), s.queryInfo)
					settled(s)
				}),
			),
	)
})
