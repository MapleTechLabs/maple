/** The Overview's derivations: defaults from the facets and the stored hint, the window, service health. */
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { formatWarehouseDateTime, parseWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { SelectEntry } from "@maple/views/kit/Select"
import { Number as Num, Array as Arr, Option, Order, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { resolveWindow, type TimeWindow } from "../../data/time-range"
import { type HealthIncident, serviceHealthCauses } from "../../kit/service-health"
import {
	deriveServiceHealthFromCauses,
	healthRank,
	type ServiceHealth,
	type ServiceHealthCause,
} from "../../kit/service-health-rollup"
import { isPresetValue, type PresetValue } from "../../kit/time-controls"
import type { HomeSearch } from "../../route/search"
import { environmentEntries } from "../../kit/EnvironmentSwitcher"
import type { FacetsHint, HealthSnapshot, OverviewFacets } from "./data"

export type { ServiceHealth, ServiceHealthCause }
export type Search = typeof HomeSearch.Type

/**
 * A query's result as the Foldkit page's `AsyncData` slot read it: none yet is `Loading`, a fetch
 * for new args over an old answer is `Refreshing`, a failure over an old answer is `Stale`.
 */
export const asData = <A>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
): AsyncData.AsyncData<A, LoadFailure> => {
	const failed = (error: LoadFailure, previous: Option.Option<AsyncResult.Success<A, LoadFailure>>) =>
		Option.match(previous, {
			onNone: () => AsyncData.Failure({ error }),
			onSome: ({ value }) => AsyncData.Stale({ error, data: value }),
		})
	return AsyncResult.matchWithError(result, {
		onInitial: () => AsyncData.Loading(),
		onError: (error, failure) => failed(error, failure.previousSuccess),
		onDefect: (defect, failure) => failed(toLoadFailure(defect), failure.previousSuccess),
		onSuccess: ({ value, waiting }) =>
			waiting ? AsyncData.Refreshing({ data: value }) : AsyncData.Success({ data: value }),
	})
}

/** What the defaults read: the URL, the stored hint and the facets once they settled. */
export type FacetsState = Readonly<{
	search: Search
	hint: FacetsHint
	facets: AsyncData.AsyncData<OverviewFacets, LoadFailure>
}>

/** The hint's preset until facets resolve (when it is still a rail preset); 6h for all-demo orgs, else 24h. */
export const defaultPreset = (state: FacetsState): PresetValue =>
	Option.match(AsyncData.getData(state.facets), {
		onNone: () => (isPresetValue(state.hint.preset) ? state.hint.preset : "24h"),
		onSome: ({ services }) =>
			services.length === 0
				? "24h"
				: Arr.every(services, (name) => Str.startsWith("demo-")(name))
					? "6h"
					: "24h",
	})

export const timePresetOf = (state: FacetsState): string => state.search.timePreset ?? defaultPreset(state)

/** Facets settled, success or failure. */
export const facetsReady = (state: FacetsState): boolean =>
	AsyncData.isSuccess(state.facets) || AsyncData.isFailure(state.facets)

const environmentsOf = (state: FacetsState): ReadonlyArray<string> =>
	Option.getOrElse(
		Option.map(AsyncData.getData(state.facets), (facets) => facets.environments),
		() => [],
	)

const hasProduction = (state: FacetsState) => Arr.contains(environmentsOf(state), "production")

/** "production" when facets list it, else all (`null`). */
const derivedDefaultEnvironment = (state: FacetsState): string | null =>
	facetsReady(state) && hasProduction(state) ? "production" : null

/** The URL wins; then the facets default; before facets, the stored hint. */
export const environmentFilter = (state: FacetsState): ReadonlyArray<string> | undefined => {
	if (state.search.environment !== undefined && state.search.environment !== "")
		return [state.search.environment]
	const fallback = facetsReady(state) ? derivedDefaultEnvironment(state) : state.hint.environment
	return fallback === null ? undefined : [fallback]
}

/** A link that specifies both choices needs no defaults from the facets probe. */
export const canFetch = (state: FacetsState): boolean => {
	const { environment, timePreset, startTime, endTime } = state.search
	return (
		facetsReady(state) ||
		state.hint.seen ||
		(!!environment && (!!timePreset || (!!startTime && !!endTime)))
	)
}

/** What most orgs' facets turn out to say. */
const LIKELY_HINT: FacetsHint = { environment: "production", preset: "24h", seen: true }

/**
 * The state a first visit warms its reads on while the facets are out. The page never shows these:
 * its own reads start once the facets answer, and join the warmed ones only when the args match.
 */
export const likelyState = (state: FacetsState): FacetsState | undefined =>
	canFetch(state) ? undefined : { ...state, hint: LIKELY_HINT }

export const ALL_ENVIRONMENTS = "__all__"

export const selectedEnvironment = (state: FacetsState): string =>
	state.search.environment ?? (hasProduction(state) ? "production" : ALL_ENVIRONMENTS)

export const environmentItems = (state: FacetsState): ReadonlyArray<SelectEntry> =>
	environmentEntries(ALL_ENVIRONMENTS, environmentsOf(state))

/** The hint the page stores once facets are ready, with whether the series sampled. */
export const derivedHint = (state: FacetsState, hasSampling: boolean): FacetsHint => ({
	environment: derivedDefaultEnvironment(state),
	preset: defaultPreset(state),
	seen: true,
	hasSampling,
})

export const isSameHint = (a: FacetsHint, b: FacetsHint) =>
	a.environment === b.environment &&
	a.preset === b.preset &&
	a.seen === b.seen &&
	(a.hasSampling ?? false) === (b.hasSampling ?? false)

/** Whether the answered series sampled; `None` until it answered. */
export const seriesSampling = (
	series: AsyncResult.AsyncResult<ReadonlyArray<{ readonly hasSampling: boolean }>, LoadFailure>,
): Option.Option<boolean> =>
	Option.map(AsyncData.getData(asData(series)), (rows) => Arr.some(rows, (row) => row.hasSampling))

/**
 * The refinement's args: the scoped window over every environment, while sampling is on. Before the
 * series answers, the stored hint says whether it will be.
 */
export const refinementArgs = <A extends { readonly environments: ReadonlyArray<string> | undefined }>(
	scoped: A | undefined,
	sampling: Option.Option<boolean>,
	hint: FacetsHint,
): A | undefined =>
	scoped === undefined ||
	scoped.environments !== undefined ||
	!Option.getOrElse(sampling, () => hint.hasSampling === true)
		? undefined
		: scoped

const FACETS_RANGE_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** The facets range: a fixed 24 h before entry, snapped to the cache grid. */
export const facetsWindowAt = (nowMs: number): TimeWindow =>
	snapRangeForCache({
		startTime: formatWarehouseDateTime(Num.subtract(nowMs, FACETS_RANGE_MS)),
		endTime: formatWarehouseDateTime(nowMs),
	})

/** The window for the URL and the current default preset; snapped until a Reload. */
export const windowOf = (
	state: FacetsState,
	timeZone: string,
	nowMs: number,
	isSnapped: boolean,
): TimeWindow =>
	resolveWindow(
		{
			startTime: state.search.startTime,
			endTime: state.search.endTime,
			preset: timePresetOf(state),
			snap: isSnapped,
			timeZone,
		},
		nowMs,
	)

/** The window plus the equally long one that ends where it starts. */
export const usageWindow = (
	window: TimeWindow,
): TimeWindow & Readonly<{ previousStartTime?: string; previousEndTime?: string }> => {
	const start = parseWarehouseDateTime(window.startTime)
	const end = parseWarehouseDateTime(window.endTime)
	if (!Number.isFinite(start) || !Number.isFinite(end)) return window
	return {
		...window,
		previousStartTime: formatWarehouseDateTime(Num.subtract(start, Num.subtract(end, start))),
		previousEndTime: formatWarehouseDateTime(start),
	}
}

export interface EnrichedService {
	readonly service: HealthSnapshot
	readonly health: ServiceHealth
	readonly causes: ReadonlyArray<ServiceHealthCause>
}

/** Alert and anomaly causes per row, worst health first, then error rate. */
export const enrichServices = (
	services: ReadonlyArray<HealthSnapshot>,
	incidents: ReadonlyArray<HealthIncident>,
	anomalies: ReadonlyArray<V2AnomalyServiceCount>,
	nowMs: number,
): ReadonlyArray<EnrichedService> => {
	const causesOf = serviceHealthCauses(incidents, anomalies, nowMs, { dropEmptyGroupKey: false })
	const enriched = Arr.map(services, (service): EnrichedService => {
		const causes = Arr.sort(causesOf(service.serviceName, service.environment), CRITICAL_FIRST)
		return { service, causes, health: deriveServiceHealthFromCauses(causes) }
	})
	return Arr.sort(enriched, WORST_FIRST)
}

const CRITICAL_FIRST = Order.mapInput(
	Order.Boolean,
	(cause: ServiceHealthCause) => cause.severity !== "critical",
)

const WORST_FIRST = Order.combine(
	Order.mapInput(Order.flip(Order.Number), (entry: EnrichedService) => healthRank(entry.health)),
	Order.mapInput(Order.flip(Order.Number), (entry: EnrichedService) => entry.service.errorRate),
)

export const countByHealth = (services: ReadonlyArray<EnrichedService>): Record<ServiceHealth, number> => ({
	healthy: Arr.filter(services, (entry) => entry.health === "healthy").length,
	degraded: Arr.filter(services, (entry) => entry.health === "degraded").length,
	unhealthy: Arr.filter(services, (entry) => entry.health === "unhealthy").length,
})
