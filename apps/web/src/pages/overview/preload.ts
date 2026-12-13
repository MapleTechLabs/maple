// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
import {
	canFetch,
	environmentFilter,
	type FacetsState,
	facetsWindowAt,
	refinementArgs,
	type Search,
	usageWindow,
	windowOf,
} from "./derive"

type Context = Pick<NativePageContext, "overviewViewer" | "orgId" | "timeZone" | "pinnedNamespace">

/** The reads the page starts once `entry` answered (a fresh mount, before the facets). */
export const overviewReadsAt = (
	context: Context,
	search: Search,
	entry: OverviewEntry,
): ReadonlyArray<AppPreload> => {
	const { orgId, timeZone, pinnedNamespace } = context
	const facetsState: FacetsState = { search, hint: entry.hint, facets: AsyncData.Loading() }
	const window = windowOf(facetsState, timeZone, entry.nowMs, true)
	const facetsWindow = facetsWindowAt(entry.nowMs)
	// Personalized sections depend on local activity and the live integration probes.
	if (context.overviewViewer)
		return [
			preloadQuery(GetOverviewFacets, { orgId, ...facetsWindow }),
			preloadQuery(ReadOverviewPresence, { orgId }),
		]
	const always: ReadonlyArray<AppPreload> = [
		preloadQuery(GetOverviewFacets, { orgId, ...facetsWindow }),
		preloadQuery(ListOpenAnomalies, { orgId }),
		preloadQuery(ReadOverviewPresence, { orgId }),
		preloadQuery(GetOverviewUsage, { orgId, ...usageWindow(window) }),
	]
	if (!canFetch(facetsState)) return always
	const scoped = {
		orgId,
		startTime: window.startTime,
		endTime: window.endTime,
		environments: environmentFilter(facetsState),
	}
	const refinement = refinementArgs(scoped, Option.none(), entry.hint)
	return [
		...always,
		preloadQuery(GetHealthSnapshot, scoped),
		preloadQuery(GetOverviewSeries, scoped),
		preloadQuery(GetLogVolume, {
			...scoped,
			namespaces: pinnedNamespace === null ? undefined : [pinnedNamespace],
		}),
		...(refinement === undefined ? [] : [preloadQuery(GetThroughputRefinement, refinement)]),
	]
}

/** A fresh mount reads the entry at `visit: 0`; its answer resolves the window the reads use. */
export const overviewPreload = (context: Context, search: Search) =>
	preloadThen(ReadOverviewEntry, { orgId: context.orgId, visit: 0 }, (entry) =>
		overviewReadsAt(context, search, entry),
	)
