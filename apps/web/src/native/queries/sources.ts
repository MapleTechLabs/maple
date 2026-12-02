// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's sources, their volumes and the clock the list reads at, as queries keyed by org. */
import { V2SourceUsageSummary } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { IdleTtl } from "../../data/idle-ttl"
import {
	listSourcePages,
	readSourcesUsage,
	SOURCES_LIST_IDLE_TTL_MS,
	SOURCES_LIST_INPUT,
	SourceList,
} from "../../page/sources/kit/data"
import { cachedRead } from "./define"

/** Every query of the sources list; a write to a source invalidates it. */
export const SourcesListTag = Query.Tag("sources-list")
/** Every query of the sources' volumes. */
export const SourcesUsageTag = Query.Tag("sources-usage")

type OrgArgs = { readonly orgId: string }

/** The list as a `ReadCache` read, under the key the top bar's source link reads too. */
export const sourcesListRead = cachedRead({
	operation: "sources.list",
	idleTtlMs: SOURCES_LIST_IDLE_TTL_MS,
	schema: SourceList,
	orgId: ({ orgId }: OrgArgs) => orgId,
	input: () => SOURCES_LIST_INPUT,
	load: () => Effect.mapError(listSourcePages, toLoadFailure),
})

/** Every source's volume over the last 24 hours, as a `ReadCache` read. */
export const sourcesUsageRead = cachedRead({
	operation: "sources.usageSummary",
	idleTtlMs: IdleTtl.retainedQuery,
	schema: V2SourceUsageSummary,
	orgId: ({ orgId }: OrgArgs) => orgId,
	input: () => ({}),
	load: () => Effect.mapError(readSourcesUsage, toLoadFailure),
})

/** Every page of the org's sources. */
export class ListSources extends Query.Service<ListSources>()("maple/ListSources", {
	args: { orgId: Schema.String },
	success: SourceList,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SourcesListTag],
}) {
	static readonly layer = this.toLayer(sourcesListRead.fetcher)
}

/** Every source's volume over the last 24 hours; the list shows without it. */
export class ListSourcesUsage extends Query.Service<ListSourcesUsage>()("maple/ListSourcesUsage", {
	args: { orgId: Schema.String },
	success: V2SourceUsageSummary,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [SourcesUsageTag],
}) {
	static readonly layer = this.toLayer(sourcesUsageRead.fetcher)
}

/** The clock the list's relative times read at: once per visit. */
export class ReadSourcesClock extends Query.Service<ReadSourcesClock>()("maple/ReadSourcesClock", {
	args: { orgId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
