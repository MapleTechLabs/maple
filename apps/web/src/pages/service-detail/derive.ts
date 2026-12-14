import {
	alignServiceApiBucketSeconds,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
} from "@maple/query-client"
import { Number as Num, Option, Schema, Array as Arr } from "effect"
import type { TimeWindow } from "../../data/time-range"
import type { PageContext } from "../../page-context"
import type { ServiceSearch } from "../../route/search"

// Pure halves of the route and the service panels: tab, environment scope, query inputs.

type Search = typeof ServiceSearch.Type

export const DEFAULT_PRESET = "12h"

/** The switcher's "no environment filter" option. */
export const ALL_ENVIRONMENTS = "all"

export const ServiceTab = Schema.Literals(["overview", "api", "operations", "dependencies", "profiles"])
export type ServiceTab = typeof ServiceTab.Type
const decodeTab = Schema.decodeUnknownOption(ServiceTab)

export const SERVICE_TABS: ReadonlyArray<{ readonly value: ServiceTab; readonly label: string }> = [
	{ value: "overview", label: "Overview" },
	{ value: "api", label: "API" },
	{ value: "operations", label: "Operations" },
	{ value: "dependencies", label: "Dependencies" },
	{ value: "profiles", label: "Profiles" },
]

type Audience = Pick<PageContext, "audience">

/**
 * The tabs the viewer is shown: only Overview for a role limited to namespaces, whose reads the
 * other tabs' rollups cannot be kept to.
 */
export const serviceTabs = (context: Audience): ReadonlyArray<(typeof SERVICE_TABS)[number]> =>
	context.audience === "scoped" ? Arr.filter(SERVICE_TABS, (tab) => tab.value === "overview") : SERVICE_TABS

/** An unknown `?tab=` (a stale link) falls back to Overview, as does every tab for a scoped role. */
export const tabOf = (search: Search, context: Audience = {}): ServiceTab => {
	const tab = Option.getOrElse(decodeTab(search.tab), (): ServiceTab => "overview")
	return context.audience === "scoped" ? "overview" : tab
}

/** `environments=[""]` from old links reads as "all"; `undefined` is every environment. */
export const environmentsOf = (search: Search): ReadonlyArray<string> | undefined => {
	const selected = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(search.environments), (environments) =>
			Arr.filter(environments, (env) => env !== ""),
		),
	)
	return selected !== undefined && selected.length > 0 ? selected : undefined
}

/** One selected environment, `"unknown"` as the raw empty value. */
export const singleDeploymentEnv = (environments: ReadonlyArray<string> | undefined): string | undefined =>
	environments?.length === 1 ? (environments[0] === "unknown" ? "" : environments[0]) : undefined

/** `windowSeconds` (service-operations.ts). */
export const windowSeconds = (window: TimeWindow): number => {
	const start = parseWarehouseDateTime(window.startTime)
	const end = parseWarehouseDateTime(window.endTime)
	return !Number.isFinite(start) || !Number.isFinite(end)
		? 0
		: Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(end, start), 1000))
}

const OPERATIONS_SPARKLINE_BUCKETS = 50
export const OPERATIONS_LIMIT = 25

/** `operationsBucketSeconds`: about 50 whole-minute buckets, at least one minute. */
export const operationsBucketSeconds = (window: TimeWindow): number =>
	Num.multiply(
		Num.ReducerMax.combine(
			1,
			Num.round(
				Num.divideUnsafe(Num.divideUnsafe(windowSeconds(window), OPERATIONS_SPARKLINE_BUCKETS), 60),
				0,
			),
		),
		60,
	)

/** The API tab's charts and sparklines: the operations bucket, aligned to what the rollups tile. */
export const apiBucketSeconds = (window: TimeWindow): number =>
	alignServiceApiBucketSeconds(operationsBucketSeconds(window))

export const callsPerSecond = (estimatedSpanCount: number, seconds: number): number =>
	seconds <= 0 ? 0 : Num.divideUnsafe(estimatedSpanCount, seconds)

/** The equally long window ending where this one starts. */
export const previousWindow = (
	window: TimeWindow,
): { previousStartTime: string; previousEndTime: string } | undefined => {
	const start = parseWarehouseDateTime(window.startTime)
	const end = parseWarehouseDateTime(window.endTime)
	if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return undefined
	return {
		previousStartTime: formatWarehouseDateTime(Num.subtract(start, Num.subtract(end, start))),
		previousEndTime: formatWarehouseDateTime(start),
	}
}

/** The open-issues window is capped at 90 days. */
export const ISSUES_DETAIL_LIMIT_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(90, 24), 60), 60),
	1000,
)
