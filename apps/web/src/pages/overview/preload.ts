/**
 * The Overview's reads before its facets answer, from the entry clock and stored hint: what the page
 * watches on its first frame, so a hovered link warms exactly those cache entries.
 */
import { Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { NativePageContext } from "../../context"
import { type AppPreload, preloadQuery, preloadThen } from "../../queries/define"
import {
	GetHealthSnapshot,
	GetLogVolume,
	GetOverviewFacets,
	GetOverviewSeries,
	GetOverviewUsage,
	GetThroughputRefinement,
	ListOpenAnomalies,
	type OverviewEntry,
	ReadOverviewEntry,
	ReadOverviewPresence,
} from "../../queries/overview"
import { ReadHome } from "../../queries/overview-home"
import { activeSections, type SectionId } from "../../data/overview-layout"
import { allowedOf, viewerKey } from "./home"
import {
	environmentFilter,
	type FacetsState,
	facetsWindowAt,
	likelyState,
	refinementArgs,
	type Search,
	usageWindow,
	windowOf,
} from "./derive"

type Context = Pick<
	NativePageContext,
	"overviewViewer" | "audience" | "orgId" | "timeZone" | "pinnedNamespace"
>

/** The filtered reads of the telemetry cards in `sections`, as the page asks for them before its facets. */
export const telemetryReads = (
	context: Context,
	search: Search,
	entry: OverviewEntry,
	sections: ReadonlyArray<SectionId>,
): ReadonlyArray<AppPreload> => {
	const { orgId, timeZone, pinnedNamespace } = context
	const facetsState: FacetsState = { search, hint: entry.hint, facets: AsyncData.Loading() }
	const window = windowOf(facetsState, timeZone, entry.nowMs, true)
	const hasServices = sections.includes("services")
	const hasTelemetry = sections.includes("telemetry")
	const always: ReadonlyArray<AppPreload> = [
		...(hasServices ? [preloadQuery(ListOpenAnomalies, { orgId })] : []),
		...(hasTelemetry ? [preloadQuery(GetOverviewUsage, { orgId, ...usageWindow(window) })] : []),
	]
	if (!(hasServices || hasTelemetry)) return always
	const scoped = {
		orgId,
		startTime: window.startTime,
		endTime: window.endTime,
		// A first visit warms the likely reads, as the page does.
		environments: environmentFilter(likelyState(facetsState) ?? facetsState),
	}
	const refinement = hasTelemetry ? refinementArgs(scoped, Option.none(), entry.hint) : undefined
	return [
		...always,
		preloadQuery(GetOverviewSeries, scoped),
		...(hasServices ? [preloadQuery(GetHealthSnapshot, scoped)] : []),
		...(hasTelemetry
			? [
					preloadQuery(GetLogVolume, {
						...scoped,
						namespaces: pinnedNamespace === null ? undefined : [pinnedNamespace],
					}),
				]
			: []),
		...(refinement === undefined ? [] : [preloadQuery(GetThroughputRefinement, refinement)]),
	]
}

/**
 * The reads the page starts once `entry` answered (a fresh mount, before the facets). A signed-in
 * viewer's cards come from this browser: with an order picked or remembered, its reads are known too.
 */
export const overviewReadsAt = (
	context: Context,
	search: Search,
	entry: OverviewEntry,
): ReadonlyArray<AppPreload> => {
	const { orgId } = context
	const base: ReadonlyArray<AppPreload> = [
		preloadQuery(GetOverviewFacets, { orgId, ...facetsWindowAt(entry.nowMs) }),
		preloadQuery(ReadOverviewPresence, { orgId }),
	]
	const key = viewerKey(context)
	if (key === null) return [...base, ...telemetryReads(context, search, entry, ["services", "telemetry"])]
	return [
		...base,
		preloadThen(ReadHome, { key, visit: 0 }, ({ state }) =>
			telemetryReads(context, search, entry, activeSections(state, [], allowedOf(context))),
		),
	]
}

/** A fresh mount reads the entry at `visit: 0`; its answer resolves the window the reads use. */
export const overviewPreload = (context: Context, search: Search) =>
	preloadThen(ReadOverviewEntry, { orgId: context.orgId, visit: 0 }, (entry) =>
		overviewReadsAt(context, search, entry),
	)
