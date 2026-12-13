// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/logs`' URL: its search, the href a filter change goes to, and the row links. */
import { type AttributeFilterEntry, toExactAttributeFilters } from "@maple/views/lib/where-clause-filters"
import type { LogRecord, LogRowLinks } from "@maple/views/kit/logs/log-row-view"
import { Option } from "effect"
import { AppRoute, hrefOf } from "../../route"
import type { LogsSearch } from "../../route/search"
import { getActiveInfraCorrelations } from "../../kit/infra-correlation/correlations"
import { logPageHref, logRowTraceHref } from "./log-links"

export type Search = typeof LogsSearch.Type

export const DEFAULT_PRESET = "12h"

// The explorer's query may carry attribute filters with `undefined` keys; the URL param never does.
export type SearchInput = Omit<Search, "attributeFilters" | "resourceAttributeFilters"> & {
	readonly attributeFilters?: ReadonlyArray<AttributeFilterEntry> | undefined
	readonly resourceAttributeFilters?: ReadonlyArray<AttributeFilterEntry> | undefined
}

/** The list's URL for a search. */
export const logsHref = (search: SearchInput): string =>
	hrefOf(
		AppRoute.Logs({
			search: {
				...search,
				attributeFilters: toExactAttributeFilters(search.attributeFilters),
				resourceAttributeFilters: toExactAttributeFilters(search.resourceAttributeFilters),
			},
		}),
	)

/** The trace page at the log's span, and the standalone `/logs/$logId` page. */
export const LOG_LINKS: LogRowLinks = {
	trace: logRowTraceHref,
	log: Option.some(logPageHref),
}

/** A log whose resource names a host or pod gets the sheet's Infrastructure tab. */
export const hasInfraCorrelations = (log: LogRecord): boolean =>
	getActiveInfraCorrelations({ ...log.resourceAttributes }).length > 0

/** A preset: the absolute bounds leave the URL. */
export const withPreset = (search: Search, timePreset: string): Search => ({
	...search,
	startTime: undefined,
	endTime: undefined,
	timePreset,
})
